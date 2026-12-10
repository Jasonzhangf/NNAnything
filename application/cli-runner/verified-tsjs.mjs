import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { repoRelative } from "../../dist/adapters/cli/source-path.js";
import { isPlainTsJsImplementationName, isTypeScriptSourceName } from "../../dist/filters/tsjs-symbol-table-policy.js";

const WORD_OPTIONS = new Set([
  "--repo", "--language", "--scope", "--symbol", "--file", "--entry-symbol", "--entry-file",
  "--max-depth", "--anchor-file", "--anchor-symbol", "--anchor-lexical-path", "--anchor-line",
  "--anchor-column", "--direction", "--tsconfig", "--rules", "--pattern", "--glob", "--limit",
  "--tool", "--result-mode", "--log-dir", "--model", "--model-server", "--models-dir",
  "--model-package", "--calls-model-package", "--handwired-root", "--call-site", "--target-file", "--read-file", "--stdout-byte-grant", "--verify-declarations",
  "--module-root", "--alias-model-package", "--symbols-model-package", "--revision", "--crate-root", "--sink-selector-package",
  "--module-layout-model-package",
]);
const SWITCH_OPTIONS = new Set([
  "--compact", "--no-model", "--no-log", "--no-debug", "--full", "--staged",
  "--fixed-strings", "--regex", "--ignore-case", "--case-sensitive", "--hidden", "--no-ignore", "--evidence-only", "--include-references",
  "--property-observation", "--property-origin", "--follow-static-import", "--module-layout",
]);
const omittedDirectories = new Set([".git", "node_modules", "dist", "target"]);
const cppLanguages = new Set(["cpp", "c++", "cc", "cxx", "hpp", "hh", "h"]);
const invalidEncoding = new TextDecoder("utf-8", { fatal: true });
const TSJS_LANGUAGES = Object.freeze({
  ts: "typescript", typescript: "typescript", js: "javascript", javascript: "javascript", tsjs: "tsjs",
});
// Strict and reserved keywords in the observer's Rust 2021 edition.
const rust2021Keywords = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern", "false",
  "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return",
  "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while",
  "abstract", "become", "box", "do", "final", "macro", "override", "priv", "try", "typeof", "unsized", "virtual", "yield",
]);
const forbiddenRawRustNames = new Set(["crate", "self", "Self", "super"]);

class RequestError extends Error {
  constructor(reasonCode, message) {
    super(message);
    this.reasonCode = reasonCode;
  }
}

function isRustLanguage(value) {
  return ["rust", "rs"].includes(value?.toLowerCase());
}

function isRust2021Identifier(spelling) {
  const raw = spelling?.startsWith("r#");
  const name = raw ? spelling.slice(2) : spelling;
  return Boolean(name && name !== "_" && /^[_\p{XID_Start}][_\p{XID_Continue}]*$/u.test(name)
    && !(raw ? forbiddenRawRustNames : rust2021Keywords).has(name.normalize("NFC")));
}

function argumentsOf(argv, rustProfile, rustModule, singleFileQuery) {
  const result = new Map();
  let invalid;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (SWITCH_OPTIONS.has(flag) || rustProfile && flag === "--capture-source") {
      result.set(flag, [...(result.get(flag) ?? []), true]);
      continue;
    }
    const next = argv[i + 1];
    const dashedSourcePath = ["--scope", "--entry-file", "--anchor-file", "--crate-root"].includes(flag) && next?.endsWith(".rs");
    const dashedModuleScope = rustModule && flag === "--scope" && next?.split(",").some(entry => entry.endsWith(".rs"));
    const dashedSingleFilePath = ["--scope", "--anchor-file"].includes(flag) && /\.(?:cpp|cc|cxx|swift)$/u.test(next ?? "");
    if (!WORD_OPTIONS.has(flag) || next === undefined
      || (flag === "--model-package" && next.startsWith("--"))
      || (singleFileQuery && next.startsWith("--") && !dashedSingleFilePath)
      || (rustProfile && next.startsWith("--") && !dashedSourcePath && !dashedModuleScope)) {
      invalid ??= flag;
      continue;
    }
    const value = argv[++i];
    const values = result.get(flag) ?? [];
    values.push(value);
    result.set(flag, values);
  }
  return {
    invalid,
    has: flag => result.has(flag),
    one: flag => result.get(flag)?.at(-1),
    many: flag => result.get(flag) ?? [],
    keys: () => [...result.keys()],
  };
}

function setOf(list) {
  return [...new Set(list.flatMap(item => item.split(",")).filter(Boolean))];
}

function checkedNumber(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > maximum) throw new Error(`invalid numeric bound ${value}`);
  return Number(value);
}

function positivePosition(value) {
  return /^\d+$/.test(value ?? "") && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
}

function repoPath(root, entry) {
  const abspath = resolve(root, entry);
  if (repoRelative(root, abspath) === null) throw new Error(`path outside repository ${entry}`);
  return abspath;
}

function readWorktree(file) {
  try {
    return invalidEncoding.decode(readFileSync(file));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    if (error instanceof TypeError || error.code === "EACCES" || error.code === "EPERM") return undefined;
    throw error;
  }
}

function worktreeView(root) {
  const texts = new Map();
  function contained(path) {
    if (!existsSync(path)) return false;
    return repoRelative(root, realpathSync(path)) !== null;
  }
  return {
    fileExists: file => contained(file) && lstatSync(file).isFile(),
    readFile(file) {
      if (!texts.has(file)) texts.set(file, contained(file) ? readWorktree(file) : undefined);
      return texts.get(file);
    },
    directoryExists: dir => contained(dir) && lstatSync(dir).isDirectory(),
    getDirectories: dir => contained(dir)
      ? readdirSync(dir, { withFileTypes: true }).filter(child => child.isDirectory()).map(child => child.name) : [],
    realpath: file => contained(file) ? realpathSync(file) : file,
  };
}

function discover(root, scopes, language, tsjsFilePattern) {
  const files = new Set();
  const issues = [];
  const visited = new Set();
  function walk(file) {
    if (visited.has(file)) return;
    visited.add(file);
    const rel = repoRelative(root, file);
    try {
      const info = lstatSync(file);
      if (info.isSymbolicLink()) return;
      if (info.isDirectory()) {
        for (const child of readdirSync(file).sort()) {
          if (!omittedDirectories.has(child)) walk(resolve(file, child));
        }
      } else if (info.isFile() && tsjsFilePattern.test(file)) {
        const js = /\.[cm]?jsx?$/i.test(file);
        if ((language === "typescript" && !js) || (language === "javascript" && js) || language === "tsjs") files.add(rel);
      }
    } catch (error) {
      issues.push({ file: rel, outcome: "failed", diagnostics: [String(error.code ?? error.message)] });
    }
  }
  for (const scope of scopes) walk(repoPath(root, scope));
  return { files: [...files].sort(), issues };
}

function emit(report, exit) {
  process.stdout.write(JSON.stringify(report) + "\n");
  return exit;
}

function compactModelTrace(trace) {
  const { candidateInputs, ...compact } = trace;
  const withoutInputs = ({ inputs, ...decision }) => decision;
  if (trace.backend === "tsjs.calls.unified-64") {
    compact.selections = trace.selections.map(({ candidateInputs, ...selection }) => selection);
  }
  if (trace.backend === "tsjs.property-origin.unified-64") {
    compact.decisions = trace.decisions.map(withoutInputs);
  }
  if (trace.backend === "tsjs.return-origin.unified-64") {
    compact.stages = trace.stages.map(stage => stage.decisions === undefined ? stage
      : { ...stage, decisions: stage.decisions.map(withoutInputs) });
  }
  return compact;
}

async function emitModelWithReplay(args, run) {
  const capture = process.env.NN_CODE_CAPTURE_MODEL_INPUTS === "1" && !args.has("--full");
  const report = await run(capture ? { ...args, has: key => key === "--full" || args.has(key) } : args);
  const exit = report.status === "achieved" ? 0 : 2;
  if (!capture) return emit(report, exit);
  // The native caller archives the full second frame and publishes only the first.
  const publicReport = JSON.stringify({ ...report, trace: compactModelTrace(report.trace) });
  const replay = JSON.stringify(report);
  process.stdout.write(publicReport + "\n" + (publicReport === replay ? "" : replay + "\n"));
  return exit;
}

async function runPackagedQuery(request, packagePath, reject, run) {
  const packageRef = packagePath ? resolve(packagePath) : null;
  if (packageRef === null) {
    return { ...reject(request, "MODEL_PACKAGE_REQUIRED", "model_load"), packageRef, model: null };
  }
  try {
    return await run(request, packageRef);
  } catch (error) {
    if (error?.code !== "MODEL_NOT_FOUND" && error?.code !== "MODEL_INCOMPATIBLE") throw error;
    const { model = null, ...loaderError } = error.detail ?? { code: error.code };
    return { ...reject(request, error.code, "model_load"), packageRef, model, message: error.message, loaderError };
  }
}

function runProcess(command, argv, cwd, input) {
  const proc = spawnSync(command, argv, { cwd, input, maxBuffer: 64 * 1024 * 1024 });
  if (proc.error) throw proc.error;
  if (proc.status === null) throw new Error(`${command} stopped by ${proc.signal}`);
  return proc;
}

function textSearch(root, scopes, args) {
  if (!args.has("--pattern")) throw new Error("--pattern is required");
  const tool = args.one("--tool") ?? "rg";
  if (tool !== "rg") throw new Error("text search supports --tool rg");
  const flags = ["--no-config", "--json", "--color", "never"];
  if (args.has("--fixed-strings") && args.has("--regex")) throw new Error("choose one pattern syntax");
  if (args.has("--ignore-case") && args.has("--case-sensitive")) throw new Error("choose one case mode");
  for (const flag of ["--fixed-strings", "--ignore-case", "--case-sensitive", "--hidden", "--no-ignore"]) {
    if (args.has(flag)) flags.push(flag);
  }
  for (const glob of args.many("--glob")) flags.push("--glob", glob);
  for (const pattern of args.many("--pattern")) flags.push("-e", pattern);
  const limit = checkedNumber(args.one("--limit"), 0);
  if (limit > 0) flags.push("--max-count", String(limit));
  flags.push("--", ...scopes.map(scope => repoPath(root, scope)));
  const result = runProcess("rg", flags, root);
  const matches = [];
  const reads = [];
  let summary = null;
  let binaryPaths = 0;
  for (const line of result.stdout.toString("utf8").split("\n").filter(Boolean)) {
    const event = JSON.parse(line);
    if (event.type === "summary") summary = event.data.stats;
    if (event.type === "begin") {
      if (event.data.path.text === undefined) binaryPaths += 1;
      else reads.push(repoRelative(root, event.data.path.text));
    }
    if (event.type !== "match" || event.data.path.text === undefined) continue;
    const row = event.data;
    matches.push({
      file: repoRelative(root, row.path.text), line: row.line_number,
      text: row.lines.text ?? null, bytes: row.lines.bytes ?? null,
      submatches: row.submatches.map(sub => ({ fromByte: sub.start, toByte: sub.end, text: sub.match.text ?? null })),
    });
  }
  const failed = result.status > 1 || binaryPaths > 0;
  const status = failed ? "incomplete" : matches.length ? "matches" : "not_found";
  return {
    matches, status, exit: failed ? 2 : result.status,
    trace: { backend: "rg", scopes, filesWithMatchEvents: reads, summary, limitPerFile: limit || null,
      error: result.stderr.toString("utf8").trim() || null, nonUtf8Paths: binaryPaths },
  };
}

function edgesFrom(index, rows, depth) {
  const pending = rows.map(row => ({ declaration: row.declaration, depth: 0, path: [] }));
  const visited = new Set(pending.map(row => row.declaration.symbolId));
  const edges = [];
  let depthLimited = false;
  for (let cursor = 0; cursor < pending.length; cursor += 1) {
    const source = pending[cursor];
    const next = index.calls.get(source.declaration.symbolId) ?? [];
    if (source.depth >= depth) {
      depthLimited ||= next.length > 0;
      continue;
    }
    for (const edge of next) {
      const path = [...source.path, edge.callSiteRef];
      edges.push({ ...edge, path, depth: source.depth + 1 });
      const target = edge.evidence.target;
      if (target !== null && !visited.has(target.symbolId)) {
        visited.add(target.symbolId);
        pending.push({ declaration: target, depth: source.depth + 1, path });
      }
    }
  }
  return { edges, depthLimited };
}

async function analyzeFlow(root, files, view, args, compiler, existingIndex) {
  const [{ readCliValueFlowGoal }, { analyzeValueFlow }] = await Promise.all([
    import("../../dist/adapters/cli/value-flow-contract.js"),
    import("../../dist/filters/cli-value-flow-policy.js"),
  ]);
  const anchorFile = args.one("--anchor-file") ?? args.one("--file");
  const anchorSymbol = args.one("--anchor-symbol") ?? args.one("--symbol");
  const maxDepth = checkedNumber(args.one("--max-depth"), 3, 3);
  const goal = readCliValueFlowGoal({
    kind: "cli.programming.value_flow", anchorFile, anchorSymbol,
    direction: args.one("--direction") ?? "origin", maxDepth,
    scopePaths: setOf(args.many("--scope")).length ? setOf(args.many("--scope")) : ["."],
    resultMode: args.one("--result-mode") ?? "all", satisfactionThreshold: 1,
    ...(args.has("--anchor-lexical-path") ? { anchorLexicalPath: args.one("--anchor-lexical-path") } : {}),
    ...(args.has("--anchor-line") ? { anchorLine: checkedNumber(args.one("--anchor-line")) } : {}),
    ...(args.has("--anchor-column") ? { anchorColumn: checkedNumber(args.one("--anchor-column")) } : {}),
  });
  const tsconfig = args.has("--tsconfig") ? repoPath(root, args.one("--tsconfig")) : undefined;
  const index = existingIndex ?? compiler.indexTsJsCode({ root, files, view, tsconfig });
  const failedReads = new Map(index.trace.reads.filter(read => read.outcome === "failed").map(read => [read.file, read.diagnostics]));
  const dynamicScopes = new Set(index.trace.dynamicScopes.map(site => site.file));
  const capturedWrites = new Set(index.trace.capturedWrites.map(site => site.file));
  const targetByCall = new Map(index.callTargets.map(({ source, target }) => [
    source.file + ":" + source.line + ":" + source.col, target,
  ]));
  const invocations = new Map();
  for (const [site, target] of targetByCall) {
    const observed = invocations.get(target.symbolId) ?? [];
    observed.push(site);
    invocations.set(target.symbolId, observed);
  }
  const corpus = [];
  const reads = [];
  for (const file of files) {
    const text = view.readFile(repoPath(root, file));
    const diagnostics = failedReads.get(file) ?? (text === undefined ? ["SOURCE_UNREADABLE"] : []);
    const deferred = [
      ...(dynamicScopes.has(file) ? ["DYNAMIC_LEXICAL_SCOPE"] : []),
      ...(capturedWrites.has(file) ? ["CAPTURED_BINDING_WRITE_UNPROVEN"] : []),
    ];
    const outcome = diagnostics.length ? "failed" : deferred.length ? "deferred" : "read";
    reads.push({ file, outcome, ...(outcome === "read" ? {} : { diagnostics: [...diagnostics, ...deferred] }) });
    if (text !== undefined && outcome === "read") corpus.push({ relPath: file, sourceText: text });
  }
  const result = analyzeValueFlow({
    goal, corpus, knownFiles: files,
    resolveCallTarget(file, span) {
      const target = targetByCall.get(file + ":" + span.startLine + ":" + span.startColumn);
      return target === undefined || invocations.get(target.symbolId).length !== 1
        ? null : { file: target.file, offset: target.offset };
    },
  });
  const incomplete = failedReads.size > 0 || index.trace.deferredProjectFiles.length > 0
    || reads.some(row => row.outcome !== "read");
  return { ...result, ...(incomplete ? { status: "unknown", resolution: "incomplete_read" } : {}),
    trace: { backend: "typescript_value_flow", reads, bindingReads: index.trace.reads,
      deferredProjectFiles: index.trace.deferredProjectFiles,
      capturedWrites: index.trace.capturedWrites,
      multipleInvocations: [...invocations].filter(([, sites]) => sites.length > 1).map(([symbolId, sites]) => ({ symbolId, sites })),
      scopes: goal.scopePaths, maxDepth: goal.maxDepth } };
}

function referencesFor(index, declarations) {
  const exits = new Map();
  for (const row of declarations) {
    for (const hit of index.references.get(row.referenceKey) ?? []) exits.set(hit.file + ":" + hit.offset, hit);
  }
  return [...exits.values()];
}

async function typedQuery(root, scopes, args, sub, compiler) {
  const raw = args.one("--language")?.toLowerCase() ?? "tsjs";
  if (!Object.hasOwn(TSJS_LANGUAGES, raw)) throw new Error(`unsupported language ${raw}`);
  const language = TSJS_LANGUAGES[raw];
  const { files, issues } = discover(root, scopes, language, compiler.tsjsFilePattern);
  const view = worktreeView(root);
  if (sub === "value-flow") {
    const flow = await analyzeFlow(root, files, view, args, compiler);
    if (issues.length) {
      return emit({ ...flow, status: "unknown", resolution: "incomplete_read",
        trace: { ...flow.trace, reads: [...flow.trace.reads, ...issues] } }, 2);
    }
    return emit(flow, flow.status === "achieved" ? 0 : flow.status === "unknown" ? 2 : 1);
  }

  const tsconfig = args.has("--tsconfig") ? repoPath(root, args.one("--tsconfig")) : undefined;
  const index = compiler.indexTsJsCode({ root, files, view, tsconfig });
  const moduleGaps = index.dependencies.filter(edge => edge.resolution === "unresolved" || edge.resolution === "dynamic");
  const trace = { ...index.trace, scopes, reads: [...index.trace.reads, ...issues], moduleGaps, modelRole: "not_used_for_confirmation" };
  const failed = trace.reads.some(receipt => receipt.outcome === "failed") || moduleGaps.length > 0
    || trace.dynamicScopes.length > 0 || trace.deferredProjectFiles.length > 0;
  let rows = index.declarations;
  const requestedFile = args.one(sub === "calls" || sub === "call-depth" ? "--entry-file" : "--file");
  const file = requestedFile === undefined ? null : repoRelative(root, repoPath(root, requestedFile));
  if (file !== null) rows = rows.filter(row => row.declaration.file === file);
  const aliases = index.aliases.filter(alias => file === null || alias.source.file === file);
  const declarationsById = new Map(index.declarations.map(row => [row.declaration.symbolId, row]));
  const aliasTarget = alias => declarationsById.get(alias.target.symbolId);
  const aliasReceipt = ({ name, source, target, aliasPath }) => ({ name, source, target, aliasPath });
  function named(name) {
    const selected = new Map(rows.filter(row => row.declaration.name === name).map(row => [row.declaration.symbolId, row]));
    for (const alias of aliases) {
      const target = alias.name === name ? aliasTarget(alias) : undefined;
      if (target !== undefined) selected.set(target.declaration.symbolId, target);
    }
    return [...selected.values()];
  }

  if (sub === "symbols") {
    const names = setOf(args.many("--symbol"));
    const limit = checkedNumber(args.one("--limit"), names.length ? 0 : 100);
    const selected = rows.filter(row => names.length === 0 || names.includes(row.declaration.name));
    const shown = limit ? selected.slice(0, limit) : selected;
    return emit({
      schema: "nnanything.nn-code.result.v1", status: failed ? "bounded_unknown" : "ok", language,
      symbolCount: selected.length, returnedSymbolCount: shown.length, truncatedByLimit: shown.length !== selected.length,
      symbols: shown.map(row => row.declaration), importCount: index.dependencies.length,
      ...(args.has("--full") ? { imports: index.dependencies,
        aliases: aliases.filter(alias => names.length === 0 || names.includes(alias.name)).map(aliasReceipt) } : {}), trace,
    }, 0);
  }

  const isCalls = sub === "calls" || sub === "call-depth";
  const depth = checkedNumber(args.one("--max-depth"), isCalls ? 1 : 4);
  if (isCalls) {
    const symbol = args.one("--entry-symbol");
    if (symbol === undefined) throw new RequestError("MISSING_REQUIRED_ARGS", "--entry-symbol is required");
    const targets = named(symbol);
    if (targets.length !== 1) return emit({
      schema: "nnanything.nn-code.calls.v1",
      status: failed || targets.length > 1 ? "bounded_unknown" : "not_found",
      reasonCode: targets.length > 1 ? "AMBIGUOUS_DECLARATION" : failed ? "INCOMPLETE_READ" : null,
      declarations: targets.map(row => row.declaration), edges: [], trace,
    }, 0);
    const paths = edgesFrom(index, targets, depth);
    return emit({
      schema: "nnanything.nn-code.calls.v1", language, entrySymbol: symbol, maxDepth: depth,
      status: failed || paths.depthLimited || paths.edges.some(edge => edge.judgment === "unknown") ? "bounded_unknown" : "achieved",
      edges: paths.edges, edgeCount: paths.edges.length, truncated: paths.depthLimited, trace,
    }, 0);
  }

  const text = args.has("--pattern") ? textSearch(root, scopes, args) : null;
  const requested = setOf(args.many("--symbol"));
  if (!requested.length && text === null) throw new Error("--symbol or --pattern is required");
  const spans = new Map();
  for (const hit of text?.matches ?? []) {
    if (hit.text === null) continue;
    const key = hit.file + ":" + hit.line;
    const line = Buffer.from(hit.text);
    const row = spans.get(key) ?? [];
    for (const match of hit.submatches) {
      row.push({
        start: line.subarray(0, match.fromByte).toString("utf8").length + 1,
        end: line.subarray(0, match.toByte).toString("utf8").length + 1,
      });
    }
    spans.set(key, row);
  }
  const overlaps = site => (spans.get(site.file + ":" + site.line) ?? [])
    .some(span => span.start < site.endCol && span.end > site.col);
  const selections = text === null ? [] : rows.filter(row =>
    overlaps(row.declaration) || (index.references.get(row.referenceKey) ?? []).some(overlaps));
  for (const alias of aliases) {
    if (!overlaps(alias.source)) continue;
    const target = aliasTarget(alias);
    if (target !== undefined && !selections.includes(target)) selections.push(target);
  }
  const names = [...new Set([...requested, ...selections.map(row => row.declaration.name)])];
  let incomplete = failed || text?.status === "incomplete";
  const results = names.map(name => {
    const matching = requested.includes(name) ? named(name)
      : selections.filter(row => row.declaration.name === name);
    const refs = referencesFor(index, matching);
    const paths = edgesFrom(index, matching, depth);
    incomplete ||= paths.depthLimited || paths.edges.some(edge => edge.judgment === "unknown");
    return {
      symbol: name, declarations: matching.map(row => row.declaration), references: refs, callees: paths.edges,
      aliases: aliases.filter(alias => alias.name === name).map(aliasReceipt),
      depthLimited: paths.depthLimited,
      valueFlow: {
        origins: refs.filter(ref => ref.role === "write" || ref.role === "read_write"),
        sinks: refs.filter(ref => ref.role !== "write"),
      },
    };
  });
  const flow = args.has("--anchor-symbol") ? await analyzeFlow(root, files, view, args, compiler, index) : null;
  return emit({
    schema: "nnanything.nn-code.query.v1",
    status: incomplete || (flow !== null && flow.status !== "achieved") ? "bounded_unknown"
      : results.some(row => row.declarations.length) ? "achieved" : "not_found",
    results, fileCount: trace.reads.length, matches: text?.matches ?? [], ...(flow === null ? {} : { flow }),
    trace: { ...trace, maxDepth: depth, ...(text === null ? {} : { text: text.trace }) },
  }, 0);
}

function git(root, argv, input) {
  const result = runProcess("git", argv, root, input);
  if (result.status !== 0) throw new Error(result.stderr.toString("utf8").trim() || `git ${argv[0]} failed`);
  return result.stdout;
}

function gitView(root, rows, stage, tsjsFilePattern) {
  const blobs = new Map();
  const directories = new Map();
  const gaps = [];
  for (const row of invalidEncoding.decode(rows).split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t");
    const columns = row.slice(0, tab).split(" ");
    if (stage && columns[2] !== "0") throw new Error("unmerged Git index");
    const relativePath = row.slice(tab + 1);
    if (!/^100(?:644|755)$/.test(columns[0])) {
      if (columns[0] === "160000" || tsjsFilePattern.test(relativePath)) {
        gaps.push({ file: relativePath, outcome: "failed", diagnostics: ["GIT_ENTRY_NOT_REGULAR_SOURCE"] });
      }
      continue;
    }
    const name = repoPath(root, relativePath);
    blobs.set(name, stage ? columns[1] : columns[2]);
    let previous = name;
    for (let dir = dirname(name); repoRelative(root, dir) !== null; dir = dirname(dir)) {
      if (!directories.has(dir)) directories.set(dir, new Set());
      if (previous !== name) directories.get(dir).add(relative(dir, previous));
      if (dir === root) break;
      previous = dir;
    }
  }
  const texts = new Map();
  return {
    gaps, blobs,
    tracked: [...blobs.keys()].map(file => repoRelative(root, file)).filter(file => tsjsFilePattern.test(file)).sort(),
    fileExists: file => blobs.has(file),
    readFile(file) {
      const identity = blobs.get(file);
      if (identity === undefined) return undefined;
      if (!texts.has(identity)) {
        const bytes = git(root, ["cat-file", "blob", identity]);
        try {
          texts.set(identity, invalidEncoding.decode(bytes));
        } catch {
          texts.set(identity, undefined);
        }
      }
      return texts.get(identity);
    },
    directoryExists: dir => directories.has(dir),
    getDirectories: dir => [...(directories.get(dir) ?? [])],
    realpath: file => file,
  };
}

function rulesOf(text, requestedLanguage) {
  if (text === undefined) throw new Error("rules file is missing from the audited Git version");
  const rules = JSON.parse(text);
  for (const language of [requestedLanguage, rules?.language]) {
    if (language !== undefined && (typeof language !== "string" || !Object.hasOwn(TSJS_LANGUAGES, language.toLowerCase()))) {
      throw new RequestError("AUDIT_LANGUAGE_UNSUPPORTED",
        "nn-code audit checks TS/JS dependencies. Use nn-code table audit with a declared call-boundary rule for Rust and other supported languages.");
    }
  }
  if (!Array.isArray(rules?.forbid) || !rules.forbid.length) throw new Error("rules.forbid must be a nonempty array");
  const ids = new Set();
  for (const rule of rules.forbid) {
    if (typeof rule?.id !== "string" || !rule.id || ids.has(rule.id)
      || ![rule.from, rule.to].every(prefix => typeof prefix === "string"
        && prefix.endsWith("/") && !isAbsolute(prefix) && !prefix.split("/").some(segment => segment === ".." || segment === "."))) {
      throw new Error("each rule requires a unique id and repository-relative from/to directory prefixes");
    }
    ids.add(rule.id);
  }
  if (rules.external !== undefined && (!Array.isArray(rules.external) || rules.external.some(item => typeof item !== "string"))) {
    throw new Error("rules.external must contain exact external specifiers");
  }
  return rules;
}

function edgeKey(edge) {
  return JSON.stringify([edge.file, edge.kind, edge.specifier, edge.expression, edge.target, edge.resolution]);
}

function audit(root, args, compiler) {
  if (!args.has("--staged") || !args.has("--rules")) throw new Error("audit requires --staged and --rules");
  const gitRoot = invalidEncoding.decode(git(root, ["rev-parse", "--show-toplevel"])).trim();
  if (realpathSync(gitRoot) !== root) throw new Error("--repo must point to the Git root");
  const head = runProcess("git", ["rev-parse", "--verify", "-q", "HEAD^{tree}"], root);
  if (head.status !== 0 && head.status !== 1) throw new Error("cannot resolve baseline HEAD");
  const before = gitView(root, head.status === 0 ? git(root, ["ls-tree", "-r", "-z", "HEAD"]) : Buffer.alloc(0), false, compiler.tsjsFilePattern);
  const after = gitView(root, git(root, ["ls-files", "--stage", "-z"]), true, compiler.tsjsFilePattern);
  const rulePath = repoPath(root, args.one("--rules"));
  const policyView = before.fileExists(rulePath) ? before : after;
  const rules = rulesOf(policyView.readFile(rulePath), args.one("--language"));
  const external = new Set(rules.external ?? []);
  const inScope = file => rules.forbid.some(rule => file.startsWith(rule.from));
  const gapInScope = gap => inScope(gap.file + "/") || rules.forbid.some(rule => rule.from.startsWith(gap.file + "/"));
  const tsconfig = args.has("--tsconfig") ? repoPath(root, args.one("--tsconfig")) : undefined;
  const baseline = compiler.tsjsDependencies(root, before.tracked.filter(inScope), before, { external, tsconfig });
  const staged = compiler.tsjsDependencies(root, after.tracked.filter(inScope), after, { external, tsconfig });
  const beforeReads = [...baseline.reads, ...before.gaps.filter(gapInScope)];
  const stagedReads = [...staged.reads, ...after.gaps.filter(gapInScope)];
  const existing = new Map();
  for (const edge of baseline.edges) {
    const key = edgeKey(edge);
    existing.set(key, (existing.get(key) ?? 0) + 1);
  }
  const added = staged.edges.filter(edge => {
    const key = edgeKey(edge);
    const count = existing.get(key) ?? 0;
    if (count === 0) return true;
    existing.set(key, count - 1);
    return false;
  });
  const violations = added.flatMap(edge => rules.forbid
    .filter(rule => edge.file.startsWith(rule.from) && edge.target?.startsWith(rule.to))
    .map(rule => ({ rule: rule.id, edge })));
  const indexChanged = before.blobs.size !== after.blobs.size
    || [...after.blobs].some(([file, oid]) => before.blobs.get(file) !== oid);
  const unresolved = [
    ...added.filter(edge => edge.resolution === "unresolved" || (!indexChanged && edge.resolution === "dynamic")),
    ...(indexChanged ? staged.edges.filter(edge => edge.resolution === "dynamic") : []),
  ];
  const failed = [...beforeReads, ...stagedReads].some(read => read.outcome === "failed");
  const status = violations.length ? "violations" : failed || unresolved.length ? "incomplete" : "passed";
  return emit({ schema: "nnanything.nn-code.dependency-audit.v1", status, added, unresolved, violations,
    trace: { backend: "typescript_compiler", baseline: "HEAD", post: "git_index", rulesSource: policyView === before ? "HEAD" : "git_index",
      beforeReads, stagedReads },
  }, status === "passed" ? 0 : status === "violations" ? 1 : 2);
}

const sub = process.argv[2];
const argv = process.argv.slice(3);
const explicitRust = argv.some((flag, index) => flag === "--language" && isRustLanguage(argv[index + 1]));
const explicitCpp = argv.some((flag, index) => flag === "--language" && cppLanguages.has(argv[index + 1]?.toLowerCase()));
const cppDeclarationRequest = explicitCpp && sub === "symbols";
const cppCallRequest = explicitCpp && ["calls", "call-depth"].includes(sub);
const cppValueRequest = explicitCpp && sub === "value-flow";
const cppQuery = cppDeclarationRequest || cppCallRequest || cppValueRequest;
const swiftQuery = ["symbols", "calls", "call-depth", "value-flow"].includes(sub)
  && argv.some((flag, index) => flag === "--language" && argv[index + 1]?.toLowerCase() === "swift");
const singleFileQuery = cppQuery || swiftQuery;
const rustEvidence = explicitRust && ["calls", "value-flow"].includes(sub) && argv.includes("--evidence-only");
const rustValue = explicitRust && sub === "value-flow" && (!rustEvidence || argv.includes("--model-package"));
const rustModule = explicitRust && sub === "symbols" && argv.includes("--module-layout");
const rustPinnedCall = explicitRust && sub === "calls"
  && ["--revision", "--crate-root", "--module-layout-model-package", "--calls-model-package"].some(flag => argv.includes(flag));
const rustRelation = explicitRust && !rustEvidence && (sub === "calls" || sub === "call-depth"
  || sub === "symbols" && argv.includes("--include-references"));
const rustProfile = rustEvidence || rustRelation || rustValue || rustModule;
const trace = { command: sub, scopes: [], backend: sub === "search" ? "rg" : "typescript_compiler", stoppedAt: "arguments" };
try {
  const args = argumentsOf(argv, rustProfile, rustModule || rustPinnedCall, singleFileQuery);
  if (args.many("--language").length > 1) throw new RequestError("ARGUMENTS_INVALID", "specify at most one language");
  const cppLanguage = args.one("--language")?.toLowerCase();
  const evidenceOnly = args.has("--evidence-only");
  if (args.invalid !== undefined && !rustProfile && !singleFileQuery) throw new Error(`invalid argument ${args.invalid}`);
  const scopeValues = args.many("--scope");
  const invalidScope = scopeValues.some(value => value.split(",").includes(""));
  if (invalidScope && !rustProfile) {
    throw new RequestError("INVALID_SCOPE", "explicit scope components must be nonempty");
  }
  const requested = setOf(scopeValues);
  const scopes = requested.length ? requested : ["."];
  trace.scopes = scopes;
  trace.stoppedAt = "repository";
  const pythonLanguage = ["python", "py"].includes(args.one("--language")?.toLowerCase());
  const rustLanguage = isRustLanguage(args.one("--language"));
  const repo = args.one("--repo") ?? process.cwd();
  const root = rustProfile || singleFileQuery ? resolve(repo) : realpathSync(repo);
  const namedRequest = sub === "symbols" && args.has("--symbol") && !args.has("--anchor-file");
  const namedEvidence = evidenceOnly && namedRequest;
  if (!namedEvidence && !rustProfile && args.has("--verify-declarations")) {
    throw new RequestError("NAMED_DECLARATION_EVIDENCE_REQUEST_INVALID", "--verify-declarations requires named declaration evidence mode");
  }
  if (swiftQuery) {
    const { rejectSwiftQuery, runSwiftQuery } = await import("../../dist/adapters/cli/swift-query-model.js");
    const named = sub === "symbols";
    const depth = args.one("--max-depth");
    const file = scopeValues[0] ?? "";
    const name = args.one("--symbol") ?? "";
    const direction = args.one("--direction");
    const position = { line: positivePosition(args.one("--anchor-line")), column: positivePosition(args.one("--anchor-column")) };
    const operation = named ? args.has("--include-references") ? "references" : "declaration" : sub === "calls" ? "calls" : direction;
    const request = { repo: root, file, operation, ...(named ? { name } : { position, maxDepth: Number(depth) }) };
    const allowed = new Set(["--repo", "--language", "--scope", "--model-package", "--compact", "--full", "--no-log"]);
    const ownFlags = named ? ["--symbol", "--include-references", "--result-mode"]
      : ["--anchor-file", "--anchor-line", "--anchor-column", "--max-depth", ...(sub === "value-flow" ? ["--direction"] : [])];
    ownFlags.forEach(flag => allowed.add(flag));
    const validTarget = named
      ? args.one("--result-mode") === "all" && /^[_\p{XID_Start}][_\p{XID_Continue}]*$/u.test(name)
      : args.one("--anchor-file") === file && position.line !== null && position.column !== null
        && (sub === "calls" ? depth === "1" || depth === "2" : sub === "value-flow" && depth === "1" && ["origin", "sink"].includes(direction));
    if (args.invalid !== undefined || !args.one("--repo") || scopeValues.length !== 1 || requested[0] !== file
      || !file.endsWith(".swift") || isAbsolute(file) || file.includes("\\") || repoRelative(root, resolve(root, file)) !== file
      || !validTarget || args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)) {
      process.exitCode = emit(rejectSwiftQuery(request, "SWIFT_QUERY_REQUEST_INVALID"), 4);
    } else {
      trace.backend = "swift.source-query.unified-64";
      trace.stoppedAt = "model_load";
      const report = await runPackagedQuery(request, args.one("--model-package"), rejectSwiftQuery, runSwiftQuery);
      process.exitCode = emit(report, report.status === "achieved" ? 0
        : ["SWIFT_SOURCE_SYMLINK_SCOPE", "RESOURCE_OUTSIDE_SCOPE", "NOT_REGULAR_FILE", "SANDBOX_ESCAPE"].includes(report.reasonCode) ? 4 : 2);
    }
  } else if (cppDeclarationRequest) {
    const { isCppQueryIdentifier } = await import("../../dist/adapters/cli/cpp-retained-observation.js");
    const references = args.has("--include-references");
    const { reject, run } = references ? await import("../../dist/adapters/cli/cpp-named-call-references.js")
      .then(module => ({ reject: module.rejectCppNamedCallReferences, run: module.runCppNamedCallReferences }))
      : await import("../../dist/adapters/cli/cpp-declaration-model.js")
        .then(module => ({ reject: module.rejectCppDeclaration, run: module.runCppDeclaration }));
    const file = scopeValues[0] ?? "";
    const name = args.one("--symbol") ?? "";
    const request = { repo: root, file, name };
    const allowed = new Set(["--repo", "--language", "--scope", "--symbol", "--result-mode", "--model-package", "--compact", "--no-log"]);
    if (references) allowed.add("--include-references");
    if (args.invalid !== undefined || !args.one("--repo") || !["cpp", "c++", "cc", "cxx"].includes(cppLanguage)
      || scopeValues.length !== 1 || requested.length !== 1 || requested[0] !== file || !/\.(?:cpp|cc|cxx)$/u.test(file)
      || isAbsolute(file) || file.includes("\\") || repoRelative(root, resolve(root, file)) !== file
      || args.one("--result-mode") !== "all" || !isCppQueryIdentifier(name)
      || args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)) {
      const reason = references ? "CPP_REFERENCE_REQUEST_INVALID" : "CPP_DECLARATION_REQUEST_INVALID";
      process.exitCode = emit(reject(request, reason, "request"), 4);
    } else {
      trace.backend = references ? "cpp.named-direct-references.unified-64" : "cpp.declaration.unified-64";
      trace.stoppedAt = "model_load";
      const report = await runPackagedQuery(request, args.one("--model-package"), reject, run);
      const unauthorized = references && ["CPP_SOURCE_SYMLINK_SCOPE", "RESOURCE_OUTSIDE_SCOPE", "NOT_REGULAR_FILE", "SANDBOX_ESCAPE"]
        .includes(report.reasonCode);
      process.exitCode = emit(report, report.status === "achieved" ? 0 : unauthorized ? 4 : 2);
    }
  } else if (cppCallRequest) {
    const depth = args.one("--max-depth");
    const twoHop = depth === "2";
    const { reject, run } = twoHop ? await import("../../dist/adapters/cli/cpp-two-hop-call-model.js")
      .then(module => ({ reject: module.rejectCppTwoHopCall, run: module.runCppTwoHopCall }))
      : await import("../../dist/adapters/cli/cpp-direct-call-model.js")
        .then(module => ({ reject: module.rejectCppDirectCall, run: module.runCppDirectCall }));
    const file = scopeValues[0] ?? "";
    const line = positivePosition(args.one("--anchor-line"));
    const column = positivePosition(args.one("--anchor-column"));
    const request = { repo: root, file, position: { line, column }, maxDepth: Number(args.one("--max-depth")) };
    const allowed = new Set(["--repo", "--language", "--scope", "--anchor-file", "--anchor-line", "--anchor-column",
      "--max-depth", "--model-package", "--compact", "--no-log"]);
    if (sub !== "calls" || args.invalid !== undefined || !args.one("--repo") || !cppLanguages.has(cppLanguage)
      || scopeValues.length !== 1 || requested.length !== 1 || requested[0] !== file || !/\.(?:cpp|cc|cxx)$/u.test(file)
      || isAbsolute(file) || file.includes("\\") || repoRelative(root, resolve(root, file)) !== file
      || args.one("--anchor-file") !== file || line === null || column === null || !["1", "2"].includes(depth)
      || args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)) {
      process.exitCode = emit(reject(request, "CPP_CALL_REQUEST_INVALID"), 4);
    } else {
      trace.backend = twoHop ? "cpp.direct-call-two-hop.unified-64" : "cpp.direct-call.unified-64";
      trace.stoppedAt = "model_load";
      const report = await runPackagedQuery(request, args.one("--model-package"), reject, run);
      process.exitCode = emit(report, report.status === "achieved" ? 0
        : ["CPP_SOURCE_SYMLINK_SCOPE", "RESOURCE_OUTSIDE_SCOPE", "NOT_REGULAR_FILE", "SANDBOX_ESCAPE"].includes(report.reasonCode) ? 4 : 2);
    }
  } else if (cppValueRequest) {
    const direction = args.one("--direction");
    const { reject, run } = direction === "sink" ? await import("../../dist/adapters/cli/cpp-local-sink-model.js")
      .then(module => ({ reject: module.rejectCppLocalSink, run: module.runCppLocalSink }))
      : await import("../../dist/adapters/cli/cpp-local-origin-model.js")
        .then(module => ({ reject: module.rejectCppLocalOrigin, run: module.runCppLocalOrigin }));
    const file = scopeValues[0] ?? "";
    const line = positivePosition(args.one("--anchor-line"));
    const column = positivePosition(args.one("--anchor-column"));
    const request = { repo: root, file, position: { line, column }, direction,
      maxDepth: Number(args.one("--max-depth")) };
    const allowed = new Set(["--repo", "--language", "--scope", "--anchor-file", "--anchor-line", "--anchor-column",
      "--direction", "--max-depth", "--model-package", "--compact", "--no-log"]);
    if (args.invalid !== undefined || !args.one("--repo") || !cppLanguages.has(cppLanguage)
      || scopeValues.length !== 1 || requested.length !== 1 || requested[0] !== file || !/\.(?:cpp|cc|cxx)$/u.test(file)
      || isAbsolute(file) || file.includes("\\") || repoRelative(root, resolve(root, file)) !== file
      || args.one("--anchor-file") !== file || line === null || column === null || args.one("--max-depth") !== "1"
      || !["origin", "sink"].includes(direction) || args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)) {
      process.exitCode = emit(reject(request, "CPP_VALUE_REQUEST_INVALID"), 4);
    } else {
      trace.backend = direction === "sink" ? "cpp.local-sink.unified-64" : "cpp.local-origin.unified-64";
      trace.stoppedAt = "model_load";
      const report = await runPackagedQuery(request, args.one("--model-package"), reject, run);
      process.exitCode = emit(report, report.status === "achieved" ? 0
        : ["CPP_SOURCE_SYMLINK_SCOPE", "RESOURCE_OUTSIDE_SCOPE", "NOT_REGULAR_FILE", "SANDBOX_ESCAPE"].includes(report.reasonCode) ? 4 : 2);
    }
  } else if (rustPinnedCall) {
    const { isRustModulePath, isRustModuleRevision } = await import("../../dist/adapters/cli/rust-module-layout.js");
    const { rejectRustPinnedCall, runRustPinnedCall } = await import("../../dist/adapters/cli/rust-pinned-call.js");
    const crateRoot = args.one("--crate-root") ?? "";
    const revision = args.one("--revision") ?? "";
    const scope = scopeValues[0]?.split(",") ?? [];
    const hasNamed = args.has("--entry-file") || args.has("--entry-symbol");
    const hasPosition = ["--anchor-file", "--anchor-line", "--anchor-column"].some(key => args.has(key));
    const name = args.one("--entry-symbol");
    const line = positivePosition(args.one("--anchor-line"));
    const column = positivePosition(args.one("--anchor-column"));
    const request = { repository: repo, revision, crateRoot, scope, maxDepth: Number(args.one("--max-depth")),
      entry: hasPosition ? { position: { line, column } } : { name: name ?? null } };
    const allowed = new Set(["--repo", "--language", "--scope", "--revision", "--crate-root", "--max-depth",
      "--entry-file", "--entry-symbol", "--anchor-file", "--anchor-line", "--anchor-column", "--model-package",
      "--module-layout-model-package", "--calls-model-package", "--capture-source", "--compact", "--no-log"]);
    const parameterErrors = [];
    if (scopeValues.length !== 1 || scope.length > 3 || !scope.includes(crateRoot)
      || scope.some(file => !isRustModulePath(file)) || new Set(scope).size !== scope.length) {
      parameterErrors.push({ argument: "--scope", message: "provide one comma-separated scope with the crate root and at most two distinct repository-relative candidate paths" });
    }
    if (!isRustModuleRevision(revision)) {
      parameterErrors.push({ argument: "--revision", message: "provide HEAD, a full commit ID, or a fully qualified refs/heads/ or refs/tags/ reference" });
    }
    if (args.one("--max-depth") !== "2") {
      parameterErrors.push({ argument: "--max-depth", message: "pinned Rust calls require depth 2" });
    }
    if (hasNamed !== hasPosition) {
      const entryArgument = hasNamed ? "--entry-file" : "--anchor-file";
      if (args.one(entryArgument) !== crateRoot) {
        parameterErrors.push({ argument: entryArgument, message: "the entry file must equal --crate-root" });
      }
    }
    if (args.invalid !== undefined || !args.one("--repo") || !rustLanguage || !crateRoot.endsWith(".rs")
      || parameterErrors.length > 0 || hasNamed === hasPosition
      || (hasNamed ? !isRust2021Identifier(name) : line === null || column === null)
      || args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)) {
      process.exitCode = emit({ ...rejectRustPinnedCall(request, "RUST_PINNED_CALL_REQUEST_INVALID", "request"), parameterErrors }, 4);
    } else {
      const packagePath = key => args.one(key) ? resolve(args.one(key)) : null;
      const report = await runRustPinnedCall(request, { composition: packagePath("--model-package"),
        layout: packagePath("--module-layout-model-package"), calls: packagePath("--calls-model-package") }, args.has("--capture-source"));
      process.exitCode = emit(report, report.status === "achieved" ? 0 : 2);
    }
  } else if (rustModule) {
    const { isRustModulePath, isRustModuleRevision, rejectRustModuleLayout, runRustModuleLayout } =
      await import("../../dist/adapters/cli/rust-module-layout.js");
    const file = args.one("--crate-root") ?? "";
    const name = args.one("--symbol") ?? "";
    const revision = args.one("--revision") ?? "";
    const scope = scopeValues[0]?.split(",") ?? [];
    const request = { repository: repo, revision, crateRoot: file, scope, name };
    const allowed = new Set(["--repo", "--language", "--scope", "--symbol", "--module-layout", "--revision", "--crate-root",
      "--model-package", "--capture-source", "--no-log", "--compact"]);
    if (args.invalid !== undefined || !args.one("--repo") || !rustLanguage || scopeValues.length !== 1
      || !file.endsWith(".rs") || !isRustModulePath(file) || !scope.includes(file) || scope.some(entry => !isRustModulePath(entry))
      || new Set(scope).size !== scope.length || !isRustModuleRevision(revision)
      || !/^(?:r#)?[A-Za-z_][A-Za-z_0-9]*$/u.test(name) || !isRust2021Identifier(name)
      || args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)) {
      process.exitCode = emit(rejectRustModuleLayout(request, "RUST_MODULE_LAYOUT_REQUEST_INVALID", "request"), 4);
    } else {
      const packagePath = args.one("--model-package");
      const report = await runRustModuleLayout(request, packagePath ? resolve(packagePath) : null, args.has("--capture-source"));
      process.exitCode = emit(report, report.status === "achieved" ? 0 : 2);
    }
  } else if (rustRelation) {
    const { runRustCallRelation, rejectRustCallRelation } = await import("../../dist/adapters/cli/rust-call-relation.js");
    const references = sub === "symbols";
    const file = scopeValues[0];
    const hasNamed = args.has("--entry-file") || args.has("--entry-symbol");
    const hasPosition = ["--anchor-file", "--anchor-line", "--anchor-column"].some(key => args.has(key));
    const name = args.one(references ? "--symbol" : "--entry-symbol");
    const depth = args.one("--max-depth") ?? "2";
    const line = positivePosition(args.one("--anchor-line"));
    const column = positivePosition(args.one("--anchor-column"));
    const allowed = new Set(["--repo", "--scope", "--language", "--compact", "--capture-source", "--no-log", "--result-mode", "--model-package",
      ...(references ? ["--include-references", "--symbol"] : ["--entry-file", "--entry-symbol", "--anchor-file", "--anchor-line", "--anchor-column", "--max-depth"])]);
    const request = references ? { kind: "references", file: file ?? null, name: name ?? null } : {
      kind: "calls", file: file ?? null, maxDepth: Number(depth),
      entry: hasPosition ? { position: { line, column } } : { name: name ?? null },
    };
    const parameterErrors = [];
    if (invalidScope || scopeValues.length !== 1 || requested.length !== 1 || requested[0] !== file
      || !file?.endsWith(".rs") || isAbsolute(file) || repoRelative(root, resolve(root, file)) !== file) {
      parameterErrors.push({ argument: "--scope", message: "provide one explicit repository-relative .rs file" });
    }
    if (!references && !["1", "2"].includes(depth)) {
      parameterErrors.push({ argument: "--max-depth", message: "single-file Rust calls support depth 1 or 2" });
    }
    for (const argument of args.keys()) {
      if (!allowed.has(argument)) parameterErrors.push({ argument, message: "unsupported option for this Rust query" });
    }
    if (sub === "call-depth") {
      process.exitCode = emit(rejectRustCallRelation(request, "MODEL_OPERATION_UNAVAILABLE", "request"), 4);
    } else if (args.invalid !== undefined || !args.one("--repo") || !rustLanguage
      || (args.one("--result-mode") ?? "all") !== "all"
      || args.keys().some(key => args.many(key).length !== 1)
      || parameterErrors.length > 0
      || (references ? !isRust2021Identifier(name) : hasNamed === hasPosition
        || (hasNamed ? args.one("--entry-file") !== file || !isRust2021Identifier(name)
          : args.one("--anchor-file") !== file || line === null || column === null))) {
      process.exitCode = emit({ ...rejectRustCallRelation(request, "RUST_CALL_RELATION_REQUEST_INVALID", "request"), parameterErrors }, 4);
    } else {
      const packagePath = args.one("--model-package");
      const report = await runRustCallRelation(root, request, packagePath ? resolve(packagePath) : null, args.has("--capture-source"));
      process.exitCode = emit(report, report.status === "achieved" ? 0 : 2);
    }
  } else if (!rustProfile && (args.has("--property-observation") || args.has("--property-origin"))) {
    const modeling = args.has("--property-origin");
    const allowed = new Set(["--repo", "--scope", "--language", "--anchor-file", "--anchor-symbol", "--anchor-line",
      "--anchor-column", "--direction", "--max-depth", "--full", "--no-log",
      ...(modeling ? ["--property-origin", "--result-mode", "--model-package"]
        : ["--property-observation", "--evidence-only"])]);
    const file = args.one("--anchor-file");
    const language = args.one("--language") ?? "tsjs";
    const line = checkedNumber(args.one("--anchor-line"), 0);
    const column = checkedNumber(args.one("--anchor-column"), 0);
    const symbol = args.one("--anchor-symbol");
    const rel = file && !isAbsolute(file) ? repoRelative(root, resolve(root, file)) : null;
    if (sub !== "value-flow" || evidenceOnly === modeling || args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)
      || scopeValues.length !== 1 || file !== rel || scopeValues[0] !== rel || !rel || !isPlainTsJsImplementationName(rel)
      || (language !== "tsjs" && language !== (isTypeScriptSourceName(rel) ? "ts" : "js"))
      || !symbol || line <= 0 || column <= 0 || (args.one("--direction") ?? "origin") !== "origin"
      || (args.one("--max-depth") ?? "1") !== "1" || (args.one("--result-mode") ?? "all") !== "all") {
      throw new RequestError(modeling ? "PROPERTY_ORIGIN_REQUEST_INVALID" : "PROPERTY_OBSERVATION_REQUEST_INVALID",
        "provide one exact scoped TS/JS property read");
    }
    const request = { repo: root, file: rel, symbol, position: { line, column } };
    if (modeling) {
      trace.stoppedAt = "property_model";
      const packagePath = args.one("--model-package");
      if (!packagePath) {
        process.exitCode = emit({ status: "rejected", reasonCode: "MODEL_PACKAGE_REQUIRED", trace }, 2);
      } else {
        const { runUnifiedPropertyOrigin } = await import("../../dist/adapters/cli/unified-property-origin.js");
        process.exitCode = await emitModelWithReplay(args,
          options => runUnifiedPropertyOrigin(request, resolve(packagePath), options.has("--full")));
      }
    } else {
      const { observeTsJsPropertyRead } = await import("../../dist/adapters/cli/tsjs-property-observation.js");
      const report = await observeTsJsPropertyRead(request);
      process.exitCode = emit(report, report.status === "observed" ? 0 : 2);
    }
  } else if (!rustProfile && ((!evidenceOnly && sub !== "symbols")
    || (["value-flow", "calls", "call-depth"].includes(sub) && pythonLanguage))) {
    trace.backend = "model";
    trace.stoppedAt = "request";
    if (sub === "search") {
      const { searchWithModel } = await import("./model-command-search.mjs");
      const report = await searchWithModel(root, scopes, args);
      process.exitCode = emit(report, report.status === "matches" ? 0 : report.status === "not_found" ? 1 : 2);
    } else if (sub === "query") {
      const { queryTsJsRelation } = await import("./model-tsjs-relation.mjs");
      const report = await queryTsJsRelation(root, scopes, args);
      process.exitCode = emit(report, report.status === "achieved" ? 0 : 2);
    } else if (sub === "value-flow" && pythonLanguage) {
      const allowed = new Set(["--repo", "--scope", "--language", "--anchor-file", "--anchor-symbol", "--anchor-line",
        "--anchor-column", "--direction", "--max-depth", "--result-mode", "--model-package", "--full", "--compact", "--no-log"]);
      const file = args.one("--anchor-file");
      const name = args.one("--anchor-symbol");
      const line = checkedNumber(args.one("--anchor-line"), 0);
      const column = checkedNumber(args.one("--anchor-column"), 0);
      const direction = args.one("--direction");
      const packagePath = args.one("--model-package");
      if (args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)
        || !args.has("--repo") || !file || isAbsolute(file) || !file.endsWith(".py") || scopeValues[0] !== file
        || repoRelative(root, resolve(root, file)) !== file || !name || line <= 0 || column <= 0
        || (direction !== "origin" && direction !== "sink") || args.one("--max-depth") !== "1"
        || args.one("--result-mode") !== "all") {
        throw new RequestError("PYTHON_VALUE_REQUEST_INVALID", "provide an exact Python span, one scoped file, and a one-hop all value query");
      }
      trace.backend = "python.local-value-flow.unified-64";
      trace.stoppedAt = "model_load";
      if (!packagePath) {
        process.exitCode = emit({ status: "rejected", reasonCode: "MODEL_PACKAGE_REQUIRED", modelSelections: [], trace }, 2);
      } else {
        const { runPythonLocalValueFlow } = await import("../../dist/adapters/cli/python-local-value-flow.js");
        const result = await runPythonLocalValueFlow({ repo: root, file, name, line, column, direction }, resolve(packagePath));
        process.exitCode = emit(result, result.status === "achieved" ? 0 : result.status === "incomplete" ? 2 : 4);
      }
    } else if (sub === "value-flow") {
      const { valueFlowWithModel } = await import("./model-value-flow.mjs");
      process.exitCode = await emitModelWithReplay(args, options => valueFlowWithModel(root, scopes, options));
    } else if (["calls", "call-depth"].includes(sub) && pythonLanguage) {
      const allowed = new Set(["--repo", "--scope", "--language", "--module-root", "--entry-file", "--entry-symbol",
        "--max-depth", "--result-mode", "--model-package", "--symbols-model-package", "--alias-model-package",
        "--full", "--compact", "--no-log"]);
      const files = scopeValues.flatMap(value => value.split(","));
      const entryFile = args.one("--entry-file");
      const entrySymbol = args.one("--entry-symbol");
      const depth = args.one("--max-depth");
      if (sub !== "calls" || !args.has("--repo") || args.one("--module-root") !== "." || args.one("--result-mode") !== "all"
        || (depth !== "1" && depth !== "2") || !entryFile || !entrySymbol || !files.includes(entryFile)
        || files.length > 3 || files.some(file => !file.endsWith(".py") || /[\\/]/u.test(file))
        || new Set(files).size !== files.length || args.keys().some(key => !allowed.has(key) || (key !== "--scope" && args.many(key).length !== 1))) {
        throw new RequestError("PYTHON_CALL_REQUEST_INVALID", "provide a Python entry within one to three scoped files and an all query");
      }
      trace.backend = "python.call-frontier.unified-64";
      trace.stoppedAt = "model_load";
      const frontierPackage = args.one("--model-package");
      const symbolPackage = args.one("--symbols-model-package");
      const aliasPackage = args.one("--alias-model-package");
      if (!frontierPackage || !symbolPackage || !aliasPackage) {
        process.exitCode = emit({ status: "rejected", reasonCode: "MODEL_PACKAGE_REQUIRED", modelSelections: [], trace }, 2);
      } else {
        const { runPythonObservedCalls } = await import("../../dist/adapters/cli/python-observed-calls.js");
        const result = await runPythonObservedCalls({ repo: root, files, entryFile, entrySymbol, maxDepth: Number(depth) },
          { frontier: resolve(frontierPackage), local: resolve(symbolPackage), alias: resolve(aliasPackage) });
        process.exitCode = emit(result, result.status === "achieved" ? 0 : result.status === "incomplete" ? 2 : 4);
      }
    } else if (sub === "calls") {
      const { callsWithModel } = await import("./model-calls.mjs");
      process.exitCode = await emitModelWithReplay(args, options => callsWithModel(root, scopes, options,
        { allowIsolatedLocalDiagnostics: true, allowWorkspaceExports: true }));
    } else {
      throw new RequestError("MODEL_OPERATION_UNAVAILABLE", "no approved model execution is connected for this operation");
    }
  } else if (rustProfile && sub === "value-flow") {
    const direction = args.one("--direction") ?? null;
    const sink = direction === "sink";
    const resultMode = args.one("--result-mode") ?? "all";
    const commands = new Set(["--repo", "--scope", "--language", "--anchor-file", "--anchor-symbol", "--anchor-line",
      "--anchor-column", "--direction", "--compact", "--no-log",
      ...(sink ? ["--model-package", "--result-mode", "--sink-selector-package", "--capture-source"]
        : rustValue ? ["--model-package", "--result-mode", "--capture-source"] : ["--evidence-only"])]);
    const file = args.one("--anchor-file") ?? null;
    const name = args.one("--anchor-symbol") ?? null;
    const line = positivePosition(args.one("--anchor-line"));
    const column = positivePosition(args.one("--anchor-column"));
    const request = { file, name, line, column, direction };
    const invalid = args.invalid !== undefined || invalidScope || !args.one("--repo") || !rustLanguage
      || scopeValues.length !== 1 || scopeValues[0] !== file || requested.length !== 1 || requested[0] !== file || !file?.endsWith(".rs")
      || isAbsolute(file) || repoRelative(root, resolve(root, file)) !== file
      || !isRust2021Identifier(name) || line === null || column === null || !sink && direction !== "origin"
      || (sink ? resultMode !== "one" && resultMode !== "all" : resultMode !== "all")
      || args.keys().some(key => !commands.has(key) || args.many(key).length !== 1);
    if (sink) {
      const { runRustValueSink, rejectRustValueSink } = await import("../../dist/adapters/cli/rust-value-sink.js");
      const sinkRequest = { ...request, resultMode };
      if (invalid) {
        process.exitCode = emit(rejectRustValueSink(sinkRequest, "RUST_VALUE_SINK_REQUEST_INVALID", "request"), 4);
      } else {
        const selectorPath = args.one("--sink-selector-package");
        const packagePath = args.one("--model-package");
        const report = await runRustValueSink(root, sinkRequest, selectorPath ? resolve(selectorPath) : null,
          packagePath ? resolve(packagePath) : null, args.has("--capture-source"));
        process.exitCode = emit(report, report.status === "achieved" ? 0 : 2);
      }
    } else if (rustValue) {
      const { runRustValueRelation, rejectRustValueRelation } = await import("../../dist/adapters/cli/rust-value-relation.js");
      if (invalid) {
        process.exitCode = emit(rejectRustValueRelation(request, "RUST_VALUE_RELATION_REQUEST_INVALID", "request"), 4);
      } else {
        const packagePath = args.one("--model-package");
        const report = await runRustValueRelation(root, request, packagePath ? resolve(packagePath) : null, args.has("--capture-source"));
        process.exitCode = emit(report, report.status === "achieved" ? 0 : 2);
      }
    } else if (invalid || !evidenceOnly) {
      process.exitCode = emit({ schema: "nnanything.nn-code.rust-value-observation.v1", status: "rejected",
        reasonCode: "RUST_VALUE_OBSERVATION_REQUEST_INVALID", request,
        caller: null, anchor: null, events: [], boundary: null, bodyCoverage: "unassessed",
        trace: { edition: "2021", semanticBinding: false, sourceReceipt: null, freshnessReceipt: null, reads: [], stoppedAt: "request" } }, 4);
    } else {
      const { observeRustValues } = await import("../../dist/adapters/cli/rust-value-observation.js");
      const report = await observeRustValues(root, request);
      process.exitCode = emit(report, report.status === "observed" ? 0 : 2);
    }
  } else if (rustEvidence) {
    const commands = new Set(["--repo", "--scope", "--language", "--entry-file", "--entry-symbol", "--evidence-only", "--compact", "--no-log"]);
    const file = args.one("--entry-file");
    const callerName = args.one("--entry-symbol");
    if (args.invalid !== undefined || invalidScope || !args.one("--repo") || !evidenceOnly || !rustLanguage
      || scopeValues.length !== 1 || scopeValues[0] !== file || requested.length !== 1 || requested[0] !== file || !file?.endsWith(".rs")
      || isAbsolute(file) || repoRelative(root, resolve(root, file)) !== file
      || !isRust2021Identifier(callerName)
      || args.keys().some(key => !commands.has(key) || args.many(key).length !== 1)) {
      process.exitCode = emit({ schema: "nnanything.nn-code.rust-call-observation.v1", status: "rejected",
        reasonCode: "RUST_CALL_OBSERVATION_REQUEST_INVALID", request: { file: file ?? null, callerName: callerName ?? null },
        caller: null, candidates: [], boundary: null, bodyCoverage: "unassessed", outcome: null,
        trace: { semanticBinding: false, sourceReceipt: null, freshnessReceipt: null, reads: [], stoppedAt: "request" } }, 4);
    } else {
      const { observeRustCalls } = await import("../../dist/adapters/cli/rust-call-observation.js");
      const report = await observeRustCalls(root, file, callerName);
      process.exitCode = emit(report, report.status === "observed" ? 0 : 2);
    }
  } else if (evidenceOnly && (["--model-package", "--calls-model-package", "--model", "--models-dir", "--model-server", "--handwired-root",
    "--call-site", "--target-file", "--stdout-byte-grant"].some(flag => args.has(flag))
    || (args.has("--read-file") && !(namedEvidence || sub === "symbols" && args.has("--anchor-file"))))) {
    throw new RequestError("CONFLICTING_QUERY_MODE", "model options cannot be used with --evidence-only");
  } else if (sub === "symbols" && rustLanguage) {
    const allowed = new Set(["--repo", "--scope", "--language", "--compact", "--full", "--no-log",
      ...(evidenceOnly ? ["--evidence-only"] : ["--symbol", "--result-mode", "--model-package"])]);
    const file = scopeValues[0];
    if (!args.has("--repo") || scopeValues.length !== 1 || !file?.endsWith(".rs") || isAbsolute(file)
      || repoRelative(root, resolve(root, file)) !== file
      || args.keys().some(key => !allowed.has(key) || args.many(key).length !== 1)) {
      throw new RequestError("RUST_OBSERVATION_REQUEST_INVALID", "provide one explicit repository-relative Rust source file");
    }
    if (evidenceOnly) {
      const { observeRustSource } = await import("../../dist/adapters/cli/rust-source-observation.js");
      const report = await observeRustSource(root, file);
      process.exitCode = emit(report, report.status === "observed" ? 0 : 2);
    } else {
      const name = args.one("--symbol");
      const packagePath = args.one("--model-package");
      if (!name || !/^(?:r#)?[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(name) || (args.one("--result-mode") ?? "all") !== "all") {
        throw new RequestError("RUST_DECLARATION_REQUEST_INVALID", "provide one exact Rust name and an all query");
      }
      trace.backend = "rust.declaration.unified-64";
      trace.stoppedAt = "model_load";
      if (!packagePath) {
        process.exitCode = emit({ status: "rejected", reasonCode: "MODEL_PACKAGE_REQUIRED", modelSelections: [], trace }, 2);
      } else {
        const { runRustDeclarationModel } = await import("../../dist/adapters/cli/rust-declaration-model.js");
        const report = await runRustDeclarationModel({ repo: root, file, name }, resolve(packagePath));
        process.exitCode = emit(report, report.status === "achieved" ? 0 : 2);
      }
    }
  } else if (sub === "symbols" && pythonLanguage) {
    const followAlias = args.has("--follow-static-import");
    const allowed = new Set(["--repo", "--scope", "--language", "--symbol", "--anchor-file", "--anchor-line",
      "--anchor-column", "--result-mode", "--compact", "--no-log", "--full",
      ...(evidenceOnly ? ["--read-file", "--evidence-only"] : ["--model-package"]),
      ...(!evidenceOnly && followAlias ? ["--follow-static-import", "--module-root", "--alias-model-package"] : [])]);
    const name = args.one("--symbol");
    const file = args.one("--anchor-file");
    const line = checkedNumber(args.one("--anchor-line"), 0);
    const column = checkedNumber(args.one("--anchor-column"), 0);
    const mode = args.one("--result-mode") ?? "all";
    const invalidCode = evidenceOnly ? "PYTHON_OBSERVATION_REQUEST_INVALID" : "PYTHON_SYMBOL_REQUEST_INVALID";
    if ((mode !== "one" && mode !== "all")
      || (followAlias && (name !== undefined || !args.has("--repo") || args.one("--module-root") !== "."))
      || (name !== undefined ? file !== undefined || args.has("--anchor-line") || args.has("--anchor-column")
        : file === undefined || line === 0 || column === 0)
      || args.keys().some(flag => !allowed.has(flag)
        || (flag !== "--scope" && flag !== "--read-file" && args.many(flag).length !== 1))) {
      throw new RequestError(invalidCode, "provide an exact name or reference position and explicit Python files");
    }
    const request = { repo: root, files: scopeValues.flatMap(value => value.split(",")), mode,
      query: name === undefined ? { kind: "reference", file, line, column } : { kind: "name", name } };
    if (evidenceOnly) {
      const { observePythonSymbols } = await import("../../dist/adapters/cli/python-symbol-observation.js");
      const result = await observePythonSymbols({ ...request, readFiles: args.many("--read-file") });
      process.exitCode = emit(result, result.status === "observed" ? 0 : result.status === "incomplete" ? 2 : 4);
    } else {
      trace.backend = "python.symbol_selector.unified-64";
      trace.stoppedAt = "model_load";
      const packagePath = args.one("--model-package");
      if (!packagePath) {
        process.exitCode = emit({ status: "rejected", reasonCode: "MODEL_PACKAGE_REQUIRED", modelSelections: [], trace }, 2);
      } else if (followAlias) {
        const aliasPackage = args.one("--alias-model-package");
        if (!aliasPackage) {
          process.exitCode = emit({ status: "rejected", reasonCode: "ALIAS_MODEL_PACKAGE_REQUIRED", modelSelections: [], trace }, 2);
        } else {
          const { runPythonStaticAlias } = await import("../../dist/adapters/cli/python-static-alias-model.js");
          const report = await runPythonStaticAlias(request, resolve(packagePath), resolve(aliasPackage));
          process.exitCode = emit(report, report.status === "achieved" ? 0 : report.status === "incomplete" ? 2 : 4);
        }
      } else {
        const { runPythonSymbolModel } = await import("../../dist/adapters/cli/python-symbol-model.js");
        const result = await runPythonSymbolModel(request, resolve(packagePath));
        process.exitCode = emit(result, result.status === "achieved" ? 0 : result.status === "incomplete" ? 2 : 4);
      }
    }
  } else if (namedRequest) {
    const name = args.one("--symbol");
    const mode = args.one("--result-mode") ?? "all";
    const requestedLanguage = args.one("--language")?.toLowerCase() ?? "tsjs";
    const language = { typescript: "ts", javascript: "js" }[requestedLanguage] ?? requestedLanguage;
    let scope = requested.length === 1 && !isAbsolute(scopes[0]) ? repoRelative(root, resolve(root, scopes[0])) : null;
    const aliasScope = !evidenceOnly && args.has("--include-references") && requested.length > 1;
    let explicitSources;
    let metadataFiles;
    if (aliasScope) {
      const rawScopes = scopeValues.flatMap(value => value.split(","));
      const paths = rawScopes.map(value => isAbsolute(value) ? null : repoRelative(root, resolve(root, value)));
      explicitSources = paths.filter(file => file !== null && isPlainTsJsImplementationName(file));
      metadataFiles = paths.filter(file => !explicitSources.includes(file));
      const unsupportedSources = metadataFiles.filter(file => file !== null && /\.[cm]?[jt]sx?$/.test(file));
      if (unsupportedSources.length > 0) {
        throw new RequestError("REFERENCE_SOURCE_EXTENSION_UNSUPPORTED",
          `Named re-export references support .ts, .js, and .mjs implementation files. Unsupported files are ${unsupportedSources.join(", ")}`);
      }
      const beyondLanguage = explicitSources.some(file => language !== "tsjs" && (language === "ts") !== isTypeScriptSourceName(file));
      if (paths.includes(null) || new Set(paths).size !== paths.length || beyondLanguage
        || explicitSources.length < 3 || explicitSources.length > 4
        || metadataFiles.some(file => !["package.json", "tsconfig.json", "jsconfig.json"].includes(basename(file))
          || !explicitSources.some(source => repoRelative(resolve(root, dirname(file)), resolve(root, source)) !== null))) {
        throw new RequestError("MODEL_REEXPORT_SCOPE_REQUIRED",
          "provide three or four explicit TS/JS sources and any authorized ancestor compiler metadata");
      }
      scope = ".";
    }
    const readFiles = args.many("--read-file").map(file => isAbsolute(file) ? null : repoRelative(root, resolve(root, file)));
    const verifyFiles = args.many("--verify-declarations").map(file => isAbsolute(file) ? null : repoRelative(root, resolve(root, file)));
    const packagePath = args.one("--model-package");
    if (!evidenceOnly && (!packagePath || args.has("--no-model"))) {
      throw new RequestError("MODEL_PACKAGE_REQUIRED", "provide a dedicated exact-name declaration selector package");
    }
    const allowed = new Set(["--repo", "--scope", "--language", "--symbol", "--result-mode", "--compact", "--no-log",
      ...(evidenceOnly ? ["--verify-declarations", "--evidence-only", "--read-file"] : ["--model-package", "--full", "--include-references"])]);
    if (!/^[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*$/u.test(name ?? "") || !["ts", "js", "tsjs"].includes(language)
      || (mode !== "one" && mode !== "all") || scope === null || readFiles.includes(null) || verifyFiles.includes(null)
      || args.keys().some(flag => !allowed.has(flag))
      || ["--symbol", "--result-mode", "--language", "--model-package", ...(aliasScope ? [] : ["--scope"])]
        .some(flag => args.many(flag).length > 1)) {
      throw new RequestError(evidenceOnly ? "NAMED_DECLARATION_EVIDENCE_REQUEST_INVALID" : "MODEL_NAMED_DECLARATION_REQUEST_INVALID",
        "provide one exact name, scope and result mode");
    }
    trace.stoppedAt = packagePath ? "model_load" : "candidate_evidence";
    const { observeTsJsNamedDeclarationEvidence } = await import("../../dist/adapters/cli/tsjs-symbol-name-evidence.js");
    const report = await observeTsJsNamedDeclarationEvidence({ repo: root, scope: scope || ".", name, language, mode, readFiles, verifyFiles,
      ...(aliasScope ? { explicitSources, metadataFiles } : {}),
      ...(args.has("--include-references") ? { includeReferences: true } : {}),
      ...(packagePath ? { packagePath: resolve(packagePath) } : {}) });
    process.exitCode = emit(report, report.status === "observed" || report.status === "achieved" ? 0 : 2);
  } else if (sub === "symbols" && (!evidenceOnly || args.has("--anchor-file"))) {
    trace.stoppedAt = "request";
    const packagePath = args.one("--model-package");
    if (!evidenceOnly && (!packagePath || args.has("--no-model"))) {
      throw new RequestError("MODEL_PACKAGE_REQUIRED", "provide a dedicated symbol selector package");
    }
    const { observeTsJsSymbolCandidates, canonicalTsJsEvidencePath } =
      await import("../../dist/adapters/cli/tsjs-symbol-candidate-evidence.js");
    const rawAnchor = args.one("--anchor-file");
    const rawRead = args.one("--read-file");
    const anchorFile = rawAnchor && !isAbsolute(rawAnchor) ? canonicalTsJsEvidencePath(root, rawAnchor) : null;
    const readFile = rawRead && !isAbsolute(rawRead) ? canonicalTsJsEvidencePath(root, rawRead) : null;
    const searchScopes = scopes.map(scope => isAbsolute(scope) ? null : repoRelative(root, resolve(root, scope)));
    const line = checkedNumber(args.one("--anchor-line"), 0);
    const column = checkedNumber(args.one("--anchor-column"), 0);
    const language = args.one("--language")?.toLowerCase();
    const tsAnchor = anchorFile && /\.[cm]?tsx?$/.test(anchorFile);
    const validLanguage = language === undefined || language === "tsjs"
      || (tsAnchor ? language === "ts" || language === "typescript" : language === "js" || language === "javascript");
    const allowed = new Set(["--repo", "--scope", "--anchor-file", "--anchor-line", "--anchor-column",
      "--language", "--compact", "--no-log", ...(evidenceOnly ? ["--evidence-only", "--read-file"] : ["--model-package"])]);
    if (!anchorFile || (rawRead !== undefined && !readFile) || !line || !column || !args.has("--scope")
      || !validLanguage || searchScopes.includes(null) || args.keys().some(flag => !allowed.has(flag))
      || ["--anchor-file", "--anchor-line", "--anchor-column", "--read-file", "--model-package"].some(flag => args.many(flag).length > 1)) {
      throw new RequestError(evidenceOnly ? "SYMBOL_EVIDENCE_REQUEST_INVALID" : "MODEL_SYMBOL_REQUEST_INVALID",
        "provide one in-scope anchor file, line and column");
    }
    trace.stoppedAt = packagePath ? "model_load" : "candidate_evidence";
    const report = await observeTsJsSymbolCandidates({ repo: root, scopes: searchScopes.map(scope => scope || "."),
      anchorFile, position: { line, column }, ...(readFile ? { readFile } : {}), ...(packagePath ? { packagePath: resolve(packagePath) } : {}) });
    process.exitCode = emit(report, report.status === "observed" || report.status === "achieved" ? 0 : 2);
  } else if (sub === "search") {
    trace.stoppedAt = "search";
    const report = textSearch(root, scopes, args);
    process.exitCode = emit({ schema: "nnanything.nn-code.text-search.v1", ...report }, report.exit);
  } else {
    trace.stoppedAt = "backend_load";
    const compiler = await import("../../dist/adapters/cli/tsjs-code-index.js");
    trace.stoppedAt = "analysis";
    process.exitCode = sub === "audit" ? audit(root, args, compiler) : await typedQuery(root, scopes, args, sub, compiler);
  }
} catch (error) {
  const modelError = error?.code === "MODEL_NOT_FOUND" || error?.code === "MODEL_INCOMPATIBLE";
  const reasonCode = error instanceof RequestError ? error.reasonCode : modelError ? error.code : "ANALYSIS_FAILED";
  process.exitCode = emit({ status: "rejected", reasonCode, message: String(error?.message ?? error), trace,
    ...(sub === "symbols" && modelError ? { modelSelections: [] } : {}) }, error instanceof RequestError ? 4 : 2);
}
