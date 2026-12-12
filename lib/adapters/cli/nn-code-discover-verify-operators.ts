import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, lstat, opendir, readFile, realpath } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import {
  analyzeRustCalls,
  parseRustSourceFile,
  resolveRustEntry,
  type RustFileInfo,
  type RustModuleStore,
} from "../../filters/rust-call-depth-policy.js";
import type { RustSpan } from "../../filters/rust-symbol-table-policy.js";
import { observeRustSource, rustIdentifierName } from "./rust-source-observation.js";
import { readConfinedSource, repoRelative } from "./source-path.js";
import type {
  BridgeCandidateHit,
  BridgeExpandReceipt,
  BridgeSearchReceipt,
  BridgeVerificationInvocation,
  BridgeVerifyReceipt,
  DiscoverVerifyOperators,
} from "./unified-discover-verify.js";

const execFileAsync = promisify(execFile);

export type DiscoverVerifyLanguage = "js" | "ts" | "rust" | "python" | "cpp" | "swift";
export type DiscoverVerifyQueryKind = "symbols" | "calls" | "value-flow";

export type RealNnCodeOperatorOptions = Readonly<{
  readonly repoRoot: string;
  readonly nnCodeBin?: string;
  readonly modelsDir?: string;
  readonly language: DiscoverVerifyLanguage;
  readonly queryKind?: DiscoverVerifyQueryKind;
  readonly includeReferences?: boolean;
  readonly maxDepth?: number;
  readonly direction?: "origin" | "sink";
  readonly anchorLine?: number;
  readonly anchorColumn?: number;
  readonly authorizedScopes?: readonly string[];
  readonly captureVerificationReceipts?: boolean;
  readonly exhaustiveReferenceScope?: boolean;
}>;

const RUST_ELIGIBILITY_FALLBACK_CODES = new Set([
  "RUST_SCOPE_UNASSESSED",
  "RUST_DECLARATION_ELIGIBILITY_UNRESOLVED",
  "RUST_ATTRIBUTE_ELIGIBILITY_UNRESOLVED",
]);

const RUST_CALLS_FALLBACK_TRIGGER_CODES = new Set([
  "RUST_CALL_RELATION_REQUEST_INVALID",
  "RUST_CALLER_SCOPE_UNASSESSED",
  "RUST_CALL_MACRO",
  "RUST_CALL_METHOD",
  "RUST_CALL_CONDITIONAL_SCOPE",
  "RUST_CALL_QUALIFIED_PATH",
  "RUST_CALL_UNSUPPORTED_CALLEE",
  "RUST_CALL_CLOSURE",
  "RUST_CALL_BODY_OBSERVATION_INCOMPLETE",
  "RUST_AST_OUTPUT_LIMIT",
  "RUST_CALL_TARGET_UNAVAILABLE",
  "RUST_CALLER_OBSERVATION_INCOMPLETE",
  "RUST_DECLARATION_ELIGIBILITY_UNRESOLVED",
  "RUST_ATTRIBUTE_ELIGIBILITY_UNRESOLVED",
]);

const RUST_CALLS_MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const RUST_CALLS_MAX_PENDING_ROUNDS = 1024;

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolveDefaultModelsDir(nnCodeBin: string): Promise<string> {
  const realBin = await realpath(nnCodeBin);
  const releaseDir = resolve(realBin, "../../..");
  const catalogPath = join(releaseDir, "model-catalog.json");
  if (!(await fileExists(catalogPath))) {
    throw new Error(`model-catalog.json not found next to ${realBin}`);
  }
  return join(releaseDir, "models");
}

async function findNearestConfigFiles(repoRoot: string, relFile: string): Promise<string[]> {
  const configs: string[] = [];
  let dir = dirname(resolve(repoRoot, relFile));
  const root = resolve(repoRoot);
  while (dir.startsWith(root)) {
    for (const name of ["tsconfig.json", "jsconfig.json", "package.json"]) {
      const candidate = join(dir, name);
      if (await fileExists(candidate)) {
        const rel = relative(root, candidate);
        if (!configs.includes(rel)) configs.push(rel);
      }
    }
    if (dir === root) break;
    dir = dirname(dir);
  }
  return configs;
}

/** Collects one-hop relative import/re-export candidates from authorized TS/JS source. */
async function collectStaticRelativeImports(repoRoot: string, scopes: readonly string[], relFile: string): Promise<string[]> {
  const absFile = resolve(repoRoot, relFile);
  const roots = scopes.map(scope => resolve(repoRoot, scope));
  const authorized = (file: string) => roots.some(scope => repoRelative(scope, file) !== null);
  if (!authorized(absFile) || repoRelative(repoRoot, absFile) === null) return [];
  let text = "";
  try {
    text = readConfinedSource(repoRoot, relFile).toString("utf8");
  } catch {
    return [];
  }
  const imports: string[] = [];
  const pattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["'](\.[^'"]+)["']/g;
  const baseDir = dirname(absFile);
  for (const match of text.matchAll(pattern)) {
    const spec = match[1];
    if (!spec) continue;
    const base = resolve(baseDir, spec);
    const candidates = extname(base)
      ? [base, base.replace(/\.js$/i, ".ts"), base.replace(/\.mjs$/i, ".mts")]
      : [`${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, join(base, "index.ts"), join(base, "index.js")];
    for (const candidate of candidates) {
      const rel = repoRelative(repoRoot, candidate);
      if (rel === null || !authorized(candidate)) continue;
      if (await fileExists(candidate) && await realpath(candidate).catch(() => null) === candidate) {
        if (rel !== relFile && !imports.includes(rel)) imports.push(rel);
        break;
      }
    }
  }
  return imports;
}

function selectSymbolModelPackage(modelsDir: string, language: DiscoverVerifyLanguage, includeReferences: boolean): string {
  switch (language) {
    case "rust":
      return join(modelsDir, includeReferences ? "rust/call/candidate.json" : "rust/declarations/candidate.json");
    case "python":
      return join(modelsDir, "python/symbols/candidate.json");
    case "cpp":
      return join(modelsDir, includeReferences ? "cpp/refs/candidate.json" : "cpp/declaration/candidate.json");
    case "swift":
      return join(modelsDir, "swift/query/candidate.json");
    case "ts":
    case "js":
    default:
      return join(modelsDir, includeReferences ? "tsjs/references/candidate.json" : "tsjs/symbols/candidate.json");
  }
}

function isSupportedLanguageFile(file: string, language: DiscoverVerifyLanguage): boolean {
  const ext = extname(file).toLowerCase();
  switch (language) {
    case "rust": return ext === ".rs";
    case "python": return ext === ".py";
    case "cpp": return ext === ".cpp" || ext === ".cc" || ext === ".cxx" || ext === ".hpp" || ext === ".h";
    case "swift": return ext === ".swift";
    case "ts": return ext === ".ts" || ext === ".tsx";
    case "js":
    default:
      return ext === ".js" || ext === ".mjs";
  }
}

const REFERENCE_SCOPE_MAX_FILES = 4;
const REFERENCE_SCOPE_MAX_ENTRIES = 1024;

async function inventoryReferenceScope(repo: string, scopes: readonly string[], language: "ts" | "js") {
  const files = new Set<string>();
  const visited = new Set<string>();
  const source = language === "ts" ? /\.(?:ts|tsx|mts|cts)$/i : /\.(?:js|jsx|mjs|cjs)$/i;
  async function walk(path: string): Promise<string | null> {
    if (visited.has(path)) return null;
    if (visited.size >= REFERENCE_SCOPE_MAX_ENTRIES) return "REFERENCE_SCOPE_ENTRY_LIMIT";
    visited.add(path);
    const rel = relative(repo, path);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep) || await realpath(path) !== path) {
      return "REFERENCE_SCOPE_PATH_UNVERIFIED";
    }
    const info = await lstat(path);
    if (info.isFile() && source.test(rel)) {
      files.add(rel);
      if (files.size > REFERENCE_SCOPE_MAX_FILES) return "REFERENCE_SCOPE_SOURCE_LIMIT";
    } else if (info.isDirectory()) {
      for await (const entry of await opendir(path)) {
        if (entry.name === ".git") continue;
        const gap = await walk(join(path, entry.name));
        if (gap !== null) return gap;
      }
    }
    return null;
  }
  for (const scope of scopes) {
    try {
      const gap = await walk(resolve(repo, scope));
      if (gap !== null) return { files: [...files].sort(), gap };
    } catch {
      return { files: [...files].sort(), gap: "REFERENCE_SCOPE_READ_FAILED" };
    }
  }
  return { files: [...files].sort(), gap: null };
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function snippetLooksLikeDeclaration(snippet: string, symbol: string): boolean {
  const escaped = escapeRegex(symbol);
  return new RegExp(
    `\\b(?:function|class|interface|type|enum|const|let|var|fn|struct|trait|mod|def)\\s+${escaped}\\b`,
  ).test(snippet);
}

type SingleFileVerifyOutcome = {
  achieved: boolean;
  outcome: "found" | "not_found" | "unknown";
  declarations: unknown[];
  references: unknown[];
  edges: unknown[];
  flowNodes: unknown[];
  gaps: { code: string; file?: string; reason: string }[];
  missingObservedDeps: string[];
  reasons: string[];
  verificationBackend: string;
};

type VerifyCli = (args: readonly string[], scopeArgs: readonly string[]) => Promise<SingleFileVerifyOutcome>;

function combineSymbolVerification(
  receiptRef: string,
  files: readonly string[],
  results: readonly SingleFileVerifyOutcome[],
): BridgeVerifyReceipt {
  const achieved = results.length > 0 && results.every(result => result.achieved);
  const declarations = results.flatMap(result => result.declarations);
  const references = results.flatMap(result => result.references);
  const gaps = results.flatMap(result => result.gaps);
  const missingObservedDeps = [...new Set(results.flatMap(result => result.missingObservedDeps))];
  const verificationBackends = [...new Set(results.map(result => result.verificationBackend))];
  const verifiedEntities = declarations.length > 0 || references.length > 0
    ? [{ files, verificationBackends, declarations, references }]
    : [];
  return {
    receiptRef,
    status: achieved ? "achieved" : "incomplete",
    outcome: achieved ? (verifiedEntities.length > 0 ? "found" : "not_found") : "unknown",
    verifiedEntities,
    gaps,
    missingObservedDeps,
    unrecoverableGap: !achieved && missingObservedDeps.length === 0,
    scopeClosureComplete: achieved && gaps.length === 0,
    remainingCandidateFiles: [],
    bindingStable: true,
    reasons: [...new Set(results.flatMap(result => result.reasons))],
  };
}

async function verifyRustDeclarationsWithRustcAst(
  repoRoot: string,
  file: string,
  symbol: string,
): Promise<SingleFileVerifyOutcome> {
  const targetName = rustIdentifierName(symbol);
  let matchedDeclarations: unknown[] = [];
  let topLevelListComplete = false;
  let nonTestMacroCount = 0;
  let testOnlyMacroCount = 0;
  const gaps: SingleFileVerifyOutcome["gaps"] = [];

  const obs = await observeRustSource(repoRoot, file, source => {
    topLevelListComplete = source.sourceLayout.topLevelListComplete;
    // Only a test-only ancestor excludes a macro from the production declaration census.
    const testModSpans = source.symbols
      .filter(rec => rec.kind === "module" && rec.cfgAttributes.some(
        attribute => /^#\s*\[\s*cfg\s*\(\s*test\s*,?\s*\)\s*\]$/.test(attribute),
      ))
      .map(rec => rec.declSpan);
    const inTestMod = (boundary: RustSpan) => testModSpans.some(module => {
      const afterStart = boundary.startLine > module.startLine
        || (boundary.startLine === module.startLine && boundary.startCol >= module.startCol);
      const beforeEnd = boundary.endLine < module.endLine
        || (boundary.endLine === module.endLine && boundary.endCol <= module.endCol);
      return afterStart && beforeEnd;
    });

    for (const mb of source.macroBoundaries) {
      if (inTestMod(mb.declSpan)) testOnlyMacroCount += 1;
      else nonTestMacroCount += 1;
    }

    const matches = source.symbols.filter(rec => rustIdentifierName(rec.name) === targetName);
    for (const rec of matches.filter(rec => rec.cfgConditional)) {
      gaps.push({
        code: "RUST_CFG_ELIGIBILITY_UNRESOLVED",
        file,
        reason: `${rec.name} at ${rec.declSpan.startLine}:${rec.declSpan.startCol} depends on ${rec.cfgAttributes.join(", ")}`,
      });
    }
    matchedDeclarations = matches.filter(rec => !rec.cfgConditional).map(rec => ({
      name: rec.name,
      kind: rec.kind,
      file: rec.file,
      declSpan: rec.declSpan,
      lexicalScope: rec.lexicalScope,
      visibility: rec.visibility,
      cfgConditional: rec.cfgConditional,
      symbolId: rec.symbolId,
      ref: JSON.stringify([rec.file, `${rec.declSpan.startLine}:${rec.declSpan.startCol}-${rec.declSpan.endLine}:${rec.declSpan.endCol}`, rec.kind]),
    }));
  });

  if (obs.status !== "observed") {
    const code = obs.reasonCode ?? "RUST_OBSERVATION_FAILED";
    return {
      achieved: false,
      outcome: "unknown",
      declarations: [],
      references: [],
      edges: [],
      flowNodes: [],
      gaps: [{ code, file, reason: code }],
      missingObservedDeps: [],
      reasons: [code],
      verificationBackend: "rustc_ast_unpretty",
    };
  }

  if (!topLevelListComplete) {
    gaps.push({ code: "RUST_DECLARATION_INVENTORY_INCOMPLETE", file, reason: "top-level Rust item list incomplete" });
  }
  if (nonTestMacroCount > 0) {
    gaps.push({
      code: "RUST_MACRO_BOUNDARY_UNASSESSED",
      file,
      reason: `file contains ${nonTestMacroCount} non-test macro boundaries (${testOnlyMacroCount} in #[cfg(test)])`,
    });
  }

  const closed = gaps.length === 0;
  return {
    achieved: closed,
    outcome: closed ? (matchedDeclarations.length > 0 ? "found" : "not_found") : "unknown",
    declarations: matchedDeclarations,
    references: [],
    edges: [],
    flowNodes: [],
    gaps,
    missingObservedDeps: [],
    reasons: gaps.map(g => g.code),
    verificationBackend: "rustc_ast_unpretty",
  };
}

async function verifyTsxDeclarationsWithTsAst(
  repoRoot: string,
  file: string,
  symbol: string,
): Promise<SingleFileVerifyOutcome> {
  const absPath = resolve(repoRoot, file);
  const content = await readFile(absPath, "utf8");
  const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const diagnostics = (sf as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  const gaps = diagnostics.map(diagnostic => {
    const location = sf.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
    return {
      code: "TSX_SYNTAX_UNVERIFIED",
      file,
      reason: `TS${diagnostic.code} at ${location.line + 1}:${location.character + 1}: ${message}`,
    };
  });
  const declarations: unknown[] = [];

  const pushDecl = (node: ts.Node, nameNode: ts.Node, kind: string) => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const end = sf.getLineAndCharacterOfPosition(node.getEnd());
    const nStart = sf.getLineAndCharacterOfPosition(nameNode.getStart(sf));
    const nEnd = sf.getLineAndCharacterOfPosition(nameNode.getEnd());
    declarations.push({
      name: symbol,
      sourceToken: symbol,
      kind,
      file,
      span: { startLine: start.line + 1, startCol: start.character + 1, endLine: end.line + 1, endCol: end.character + 1 },
      nameSpan: { startLine: nStart.line + 1, startCol: nStart.character + 1, endLine: nEnd.line + 1, endCol: nEnd.character + 1 },
      ref: JSON.stringify([file, `${nStart.line + 1}:${nStart.character + 1}-${nEnd.line + 1}:${nEnd.character + 1}`, kind]),
    });
  };

  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === symbol) pushDecl(node, node.name, "function");
    else if (ts.isClassDeclaration(node) && node.name?.text === symbol) pushDecl(node, node.name, "class");
    else if (ts.isInterfaceDeclaration(node) && node.name.text === symbol) pushDecl(node, node.name, "interface");
    else if (ts.isTypeAliasDeclaration(node) && node.name.text === symbol) pushDecl(node, node.name, "type");
    else if (ts.isEnumDeclaration(node) && node.name.text === symbol) pushDecl(node, node.name, "enum");
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === symbol) pushDecl(node, node.name, "variable");
    ts.forEachChild(node, visit);
  };
  if (gaps.length === 0) visit(sf);

  return {
    achieved: gaps.length === 0,
    outcome: gaps.length > 0 ? "unknown" : declarations.length > 0 ? "found" : "not_found",
    declarations,
    references: [],
    edges: [],
    flowNodes: [],
    gaps,
    missingObservedDeps: [],
    reasons: gaps.map(gap => gap.code),
    verificationBackend: "typescript_tsx_ast",
  };
}

async function verifyRustCallsWithTreeSitter(
  repoRoot: string,
  entryFile: string,
  symbol: string,
  maxDepth: number,
  authorizedScopes: readonly string[],
  observedFiles: readonly string[],
): Promise<SingleFileVerifyOutcome> {
  const parsed = new Map<string, RustFileInfo>();
  const missing = new Set<string>();
  const requested = new Set<string>();

  const loadRelFile = async (rel: string): Promise<void> => {
    const norm = rel.replace(/\\/g, "/");
    if (parsed.has(norm) || missing.has(norm)) return;
    try {
      const abs = resolve(repoRoot, norm);
      const real = await realpath(abs);
      if (real !== repoRoot && !real.startsWith(`${repoRoot}/`)) {
        missing.add(norm);
        return;
      }
      const text = await readFile(real, "utf8");
      if (Buffer.byteLength(text, "utf8") > RUST_CALLS_MAX_SOURCE_BYTES) {
        missing.add(norm);
        return;
      }
      parsed.set(norm, parseRustSourceFile(norm, text));
    } catch {
      missing.add(norm);
    }
  };

  const initialFiles = new Set<string>([entryFile, ...observedFiles]);
  for (const rel of initialFiles) {
    await loadRelFile(rel);
  }

  // Pick the file that actually declares `symbol` if `entryFile` is only a caller site.
  let resolvedEntryFile = entryFile;
  const currentEntryInfo = parsed.get(entryFile);
  if (!currentEntryInfo || resolveRustEntry(currentEntryInfo, symbol).status === "not_found") {
    for (const rel of observedFiles) {
      const info = parsed.get(rel);
      if (info && resolveRustEntry(info, symbol).status !== "not_found") {
        resolvedEntryFile = rel;
        break;
      }
    }
  }

  const effectiveScopes = authorizedScopes.length > 0 ? [...authorizedScopes] : [...initialFiles];
  const store: RustModuleStore = Object.freeze({
    get: (relPath: string) => parsed.get(relPath.replace(/\\/g, "/")),
    has: (relPath: string) => parsed.has(relPath.replace(/\\/g, "/")),
    isMissing: (relPath: string) => missing.has(relPath.replace(/\\/g, "/")),
    request: (relPath: string) => {
      requested.add(relPath.replace(/\\/g, "/"));
    },
  });

  let analysis = analyzeRustCalls(store, effectiveScopes, resolvedEntryFile, symbol, maxDepth, {
    expandMacroBoundaries: true,
    resolveUniqueGlobUses: true,
  });

  for (let round = 0; round < RUST_CALLS_MAX_PENDING_ROUNDS && analysis.pendingReads.length > 0; round += 1) {
    const batch = [...analysis.pendingReads];
    let loadedAny = false;
    for (const rel of batch) {
      const beforeParsed = parsed.size;
      const beforeMissing = missing.size;
      await loadRelFile(rel);
      if (parsed.size > beforeParsed || missing.size > beforeMissing) loadedAny = true;
    }
    if (!loadedAny) break;
    analysis = analyzeRustCalls(store, effectiveScopes, resolvedEntryFile, symbol, maxDepth, {
      expandMacroBoundaries: true,
      resolveUniqueGlobUses: true,
    });
  }

  if (analysis.entryResolution !== "ok") {
    const code = analysis.entryResolution === "ambiguous_entry_symbol"
      ? "RUST_CALL_TARGET_AMBIGUOUS"
      : "RUST_CALL_TARGET_UNAVAILABLE";
    return {
      achieved: false,
      outcome: analysis.entryResolution === "entry_not_found" ? "not_found" : "unknown",
      declarations: [],
      references: [],
      edges: [],
      flowNodes: [],
      gaps: [{ code, file: resolvedEntryFile, reason: `${code}: ${symbol}` }],
      missingObservedDeps: [],
      reasons: [code],
      verificationBackend: "tree_sitter_rust_call_graph",
    };
  }

  const edges = analysis.edges.map(edge => {
    const callerFile = edge.callerId.split("#")[0] ?? resolvedEntryFile;
    return {
      kind: "call_edge",
      caller: edge.callerId,
      callee: edge.calleeId,
      file: callerFile,
      line: edge.callsiteSpan.startLine,
      column: edge.callsiteSpan.startColumn,
      resolutionKind: edge.resolutionKind,
      isCycleEdge: edge.isCycleEdge,
      snippet: edge.evidenceSnippet,
      ref: `${edge.callerId}->${edge.calleeId}@${edge.callsiteSpan.startLine}:${edge.callsiteSpan.startColumn}`,
    };
  });

  // Group internal unresolved callsites concisely by (reasonCode, callerFile, calleeExpr);
  // external std/crate leaf calls (`EXTERNAL_CRATE_OR_STD_CALL`) are external boundaries.
  const grouped = new Map<string, {
    code: string;
    file: string;
    calleeExpr: string;
    firstLine: number;
    firstCol: number;
    count: number;
  }>();
  for (const item of analysis.unresolvedCallsites) {
    if (item.reasonCode === "EXTERNAL_CRATE_OR_STD_CALL") continue;
    const callerFile = item.callerId.split("#")[0] ?? resolvedEntryFile;
    const key = `${item.reasonCode}\u0000${callerFile}\u0000${item.calleeExpr}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      grouped.set(key, {
        code: item.reasonCode,
        file: callerFile,
        calleeExpr: item.calleeExpr,
        firstLine: item.callsiteSpan.startLine,
        firstCol: item.callsiteSpan.startColumn,
        count: 1,
      });
    }
  }

  const gaps = [...grouped.values()].map(entry => ({
    code: entry.code,
    file: entry.file,
    reason: `${entry.calleeExpr} at ${entry.firstLine}:${entry.firstCol}${entry.count > 1 ? ` (${entry.count} occurrences)` : ""}`,
  }));

  const achieved = gaps.length === 0;
  return {
    achieved,
    outcome: achieved ? "found" : "unknown",
    declarations: [],
    references: [],
    edges,
    flowNodes: [],
    gaps,
    missingObservedDeps: [],
    reasons: [...new Set(gaps.map(g => g.code))],
    verificationBackend: "tree_sitter_rust_call_graph",
  };
}

/**
 * Creates real deterministic operators backed by `rg`, `nn-code` CLI, `rustc` AST, `tree-sitter-rust`, and TypeScript AST.
 * Supports `symbols`, `calls`, and `value-flow` under the same trained 64-dim A-head model.
 */
export async function createRealNnCodeOperators(
  options: RealNnCodeOperatorOptions,
): Promise<DiscoverVerifyOperators> {
  const repoRoot = await realpath(options.repoRoot);
  const nnCodeBin = options.nnCodeBin ?? "/Users/fanzhang/.local/bin/nn-code";
  const modelsDir = options.modelsDir ?? await resolveDefaultModelsDir(nnCodeBin);
  const queryKind: DiscoverVerifyQueryKind = options.queryKind ?? "symbols";
  const tsjsCalls = queryKind === "calls" && (options.language === "ts" || options.language === "js");
  const includeReferences = options.includeReferences ?? (options.language !== "rust" && options.language !== "python");
  const maxDepth = options.maxDepth ?? (queryKind === "value-flow" ? 1 : 2);
  const direction = options.direction ?? "origin";
  const configuredScopes = options.authorizedScopes && options.authorizedScopes.length > 0
    ? [...options.authorizedScopes]
    : null;
  const referenceInventory = options.exhaustiveReferenceScope && includeReferences && queryKind === "symbols"
    && (options.language === "ts" || options.language === "js") && configuredScopes !== null
    ? inventoryReferenceScope.bind(null, repoRoot, configuredScopes, options.language)
    : undefined;

  async function execNnCodeJson(
    args: readonly string[], scopeArgs: readonly string[], invocations?: BridgeVerificationInvocation[],
  ): Promise<SingleFileVerifyOutcome> {
    // TS/JS call and value workers omit their actual model vectors without --full.
    const full = invocations !== undefined && queryKind !== "symbols" && (options.language === "ts" || options.language === "js");
    const argv = full ? [...args, "--full"] : [...args];
    const invocation = { argv, cwd: repoRoot, exitCode: null as number | null, stderr: "", response: null as unknown };
    invocations?.push(invocation);
    const result = await execFileAsync(nnCodeBin, argv, { cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 }).then(
      ({ stdout, stderr }) => ({ stdout, stderr, exitCode: 0, failure: "" }),
      (error: { stdout?: string; stderr?: string; code?: number | string; message: string }) => ({
        stdout: error.stdout ?? "", stderr: error.stderr ?? "", failure: error.message,
        exitCode: typeof error.code === "number" ? error.code : null,
      }),
    );
    invocation.exitCode = result.exitCode;
    invocation.stderr = result.stderr;
    const failure = (code: string, reason: string): SingleFileVerifyOutcome => ({
      achieved: false, outcome: "unknown", declarations: [], references: [], edges: [], flowNodes: [],
      gaps: [{ code, reason }], missingObservedDeps: [], reasons: [code], verificationBackend: "nn-code-cli",
    });
    if (!result.stdout.trim()) return failure("NN_CODE_EXEC_FAILED", result.stderr || result.failure);
    let payload: {
      status?: string;
      outcome?: string;
      declarations?: unknown[];
      references?: unknown[];
      edges?: unknown[];
      nodes?: unknown[];
      origins?: unknown[];
      sinks?: unknown[];
      gaps?: Array<string | { code?: string; reasonCode?: string; file?: string; reason?: string; message?: string }>;
      reasons?: string[];
      reason?: string;
      reasonCode?: string;
    };
    try {
      payload = JSON.parse(result.stdout);
    } catch (error) {
      return failure("NN_CODE_RESPONSE_INVALID", String(error));
    }
    if (typeof payload?.status !== "string") return failure("NN_CODE_RESPONSE_INVALID", "verification status missing");
    invocation.response = payload;

    const achieved = payload.status === "achieved";
    const decls = Array.isArray(payload.declarations) ? payload.declarations : [];
    const refs = Array.isArray(payload.references) ? payload.references : [];
    const edges = Array.isArray(payload.edges) ? payload.edges : [];
    const flowNodes = Array.isArray(payload.nodes)
      ? payload.nodes
      : Array.isArray(payload.origins)
        ? payload.origins
        : Array.isArray(payload.sinks)
          ? payload.sinks
          : [];
    const rawGaps = Array.isArray(payload.gaps) ? payload.gaps : [];
    const normalizedGaps = rawGaps.map(gap => typeof gap === "string" ? { code: gap, reason: gap } : ({
      code: gap.code ?? gap.reasonCode ?? payload.reasonCode ?? payload.reason ?? "UNKNOWN_GAP",
      ...(gap.file ? { file: gap.file } : {}),
      reason: gap.reason ?? gap.message ?? gap.code ?? "unverified",
    }));
    if (!achieved && normalizedGaps.length === 0) {
      const fallbackCode = payload.reasonCode ?? payload.reason ?? payload.reasons?.[0] ?? "VERIFY_INCOMPLETE";
      normalizedGaps.push({
        code: fallbackCode,
        ...(scopeArgs.length === 1 ? { file: scopeArgs[0] } : {}),
        reason: fallbackCode,
      });
    }

    const missingObservedDeps = normalizedGaps
      .filter(gap => gap.code === "SOURCE_NOT_IN_OBSERVED_SET" && gap.file)
      .map(gap => gap.file!);

    return {
      achieved,
      outcome: payload.outcome === "not_found" || payload.outcome === "scope_exhausted_no_match"
        ? "not_found"
        : achieved ? "found" : "unknown",
      declarations: decls,
      references: refs,
      edges,
      flowNodes,
      gaps: normalizedGaps,
      missingObservedDeps,
      reasons: payload.reasons ?? (payload.reasonCode ? [payload.reasonCode] : payload.reason ? [payload.reason] : []),
      verificationBackend: `nn-code-${queryKind}-cli`,
    };
  }

  async function runSingleSymbolVerify(
    execute: VerifyCli,
    symbol: string,
    resultMode: "one" | "all",
    scopeArgs: readonly string[],
    configFiles: readonly string[],
  ): Promise<SingleFileVerifyOutcome> {
    const modelPkg = selectSymbolModelPackage(modelsDir, options.language, includeReferences);
    const cliResultMode = options.language === "rust" ? "all" : resultMode;
    const args = [
      "symbols",
      "--repo", repoRoot,
      "--language", options.language,
      "--symbol", symbol,
      "--result-mode", cliResultMode,
      "--model-package", modelPkg,
      "--no-log",
    ];
    if (includeReferences && options.language !== "python") {
      args.push("--include-references");
    }
    for (const s of scopeArgs) args.push("--scope", s);
    for (const cfg of configFiles) args.push("--scope", cfg);
    return execute(args, scopeArgs);
  }

  async function runCallsVerify(
    execute: VerifyCli,
    symbol: string,
    resultMode: "one" | "all",
    observedFiles: readonly string[],
    configFiles: readonly string[],
    candidateHits: readonly BridgeCandidateHit[],
  ): Promise<SingleFileVerifyOutcome> {
    const entryFile = observedFiles[0];
    if (!entryFile) {
      return {
        achieved: false, outcome: "unknown", declarations: [], references: [], edges: [], flowNodes: [],
        gaps: [{ code: "CALL_ENTRY_FILE_MISSING", reason: "no observed entry file for calls" }],
        missingObservedDeps: [], reasons: ["CALL_ENTRY_FILE_MISSING"], verificationBackend: "nn-code-calls-cli",
      };
    }
    if (options.language === "rust") {
      // Primary `nn-code calls --language rust` (`rust/call` 64-dim model) accepts a single `.rs` `--scope`
      // and `--max-depth` in {1, 2}. Run it first on the single entry file; if it hits macro/method/large-file/
      // eligibility boundaries or multi-file/depth>2 scope, fall back to `tree_sitter_rust_call_graph`.
      const clampedDepth = Math.max(1, Math.min(2, maxDepth));
      const rustArgs = [
        "calls",
        "--repo", repoRoot,
        "--language", "rust",
        "--max-depth", String(clampedDepth),
        "--no-log",
        "--scope", entryFile,
        "--entry-file", entryFile,
        "--entry-symbol", symbol,
        "--model-package", join(modelsDir, "rust/call/candidate.json"),
      ];
      const primary = await execute(rustArgs, [entryFile]);
      const needsTreeSitterFallback =
        !primary.achieved
        || maxDepth > 2
        || observedFiles.length > 1
        || primary.gaps.some(g => RUST_CALLS_FALLBACK_TRIGGER_CODES.has(g.code));
      if (!needsTreeSitterFallback) {
        return primary;
      }
      const tsOutcome = await verifyRustCallsWithTreeSitter(
        repoRoot,
        entryFile,
        symbol,
        maxDepth,
        configuredScopes ?? observedFiles,
        observedFiles,
      );
      if (tsOutcome.achieved || tsOutcome.edges.length > primary.edges.length || primary.gaps.some(g => RUST_CALLS_FALLBACK_TRIGGER_CODES.has(g.code))) {
        return tsOutcome;
      }
      return primary;
    }

    const args = ["calls", "--repo", repoRoot, "--language", options.language, "--max-depth", String(maxDepth), "--no-log"];
    for (const f of observedFiles) args.push("--scope", f);
    for (const c of configFiles) args.push("--scope", c);

    if (options.language === "ts" || options.language === "js") {
      args.push("--entry-file", entryFile, "--entry-symbol", symbol, "--result-mode", resultMode,
        "--model-package", join(modelsDir, "tsjs/calls/candidate.json"));
    } else if (options.language === "python") {
      args.push("--module-root", ".", "--entry-file", entryFile, "--entry-symbol", symbol, "--result-mode", resultMode,
        "--model-package", join(modelsDir, "python/calls/candidate.json"),
        "--symbols-model-package", join(modelsDir, "python/symbols/candidate.json"),
        "--alias-model-package", join(modelsDir, "python/aliases/candidate.json"));
    } else {
      const hit = candidateHits.find(h => h.file === entryFile) ?? candidateHits[0];
      const line = options.anchorLine ?? hit?.line ?? 1;
      const col = options.anchorColumn ?? hit?.column ?? 1;
      const pkg = options.language === "swift"
        ? join(modelsDir, "swift/query/candidate.json")
        : join(modelsDir, maxDepth <= 1 ? "cpp/call/candidate.json" : "cpp/two-hop/candidate.json");
      args.push("--anchor-file", entryFile, "--anchor-line", String(line), "--anchor-column", String(col), "--model-package", pkg);
    }
    return execute(args, observedFiles);
  }

  async function runValueFlowVerify(
    execute: VerifyCli,
    symbol: string,
    resultMode: "one" | "all",
    observedFiles: readonly string[],
    configFiles: readonly string[],
    candidateHits: readonly BridgeCandidateHit[],
  ): Promise<SingleFileVerifyOutcome> {
    const anchorFile = observedFiles[0];
    if (!anchorFile) {
      return {
        achieved: false, outcome: "unknown", declarations: [], references: [], edges: [], flowNodes: [],
        gaps: [{ code: "VALUE_FLOW_ANCHOR_MISSING", reason: "no observed anchor file for value-flow" }],
        missingObservedDeps: [], reasons: ["VALUE_FLOW_ANCHOR_MISSING"], verificationBackend: "nn-code-value-flow-cli",
      };
    }
    const hitsInFile = candidateHits.filter(h => h.file === anchorFile);
    // For origin, default to the last occurrence (typically a read); for sink, default to the first (typically a write).
    const pickedHit = direction === "origin" ? hitsInFile.at(-1) : hitsInFile[0];
    const line = options.anchorLine ?? pickedHit?.line ?? 1;
    const col = options.anchorColumn ?? pickedHit?.column ?? 1;

    const args = [
      "value-flow", "--repo", repoRoot, "--language", options.language,
      "--anchor-file", anchorFile, "--anchor-line", String(line), "--anchor-column", String(col),
      "--direction", direction, "--no-log",
    ];
    for (const f of observedFiles) args.push("--scope", f);
    for (const c of configFiles) args.push("--scope", c);

    if (options.language === "ts" || options.language === "js") {
      args.push("--anchor-symbol", symbol, "--max-depth", String(maxDepth),
        "--model-package", join(modelsDir, "tsjs/values/candidate.json"));
      if (maxDepth >= 2) {
        args.push("--calls-model-package", join(modelsDir, "tsjs/calls/candidate.json"));
      }
    } else if (options.language === "rust") {
      args.push("--anchor-symbol", symbol, "--model-package", join(modelsDir, "rust/rust-origin/candidate.json"));
      if (direction === "sink") {
        args.push("--sink-selector-package", join(modelsDir, "rust/rust-sink/candidate.json"));
      }
    } else if (options.language === "python") {
      args.push("--anchor-symbol", symbol, "--max-depth", String(maxDepth), "--result-mode", resultMode,
        "--model-package", join(modelsDir, "python/values/candidate.json"));
    } else if (options.language === "cpp") {
      args.push("--max-depth", String(maxDepth),
        "--model-package", join(modelsDir, direction === "sink" ? "cpp/sink/candidate.json" : "cpp/origin/candidate.json"));
    } else {
      args.push("--max-depth", String(maxDepth), "--model-package", join(modelsDir, "swift/query/candidate.json"));
    }
    return execute(args, observedFiles);
  }

  return {
    async search({ authorizedScope, symbol, observedFiles }): Promise<BridgeSearchReceipt> {
      const receiptRef = `rg:${randomUUID()}`;
      const scopeList = configuredScopes ?? [authorizedScope];
      const targets = scopeList.map(s => resolve(repoRoot, s));
      let stdout = "";
      let exitCode = 0;
      try {
        const result = await execFileAsync(
          "rg",
          ["--no-config", "--json", "-n", "-F", "--no-follow", "-e", symbol, "--", ...targets],
          { cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 },
        );
        stdout = result.stdout;
      } catch (error: unknown) {
        const err = error as { code?: number; stdout?: string; stderr?: string };
        if (err.code === 1) {
          exitCode = 1;
          stdout = err.stdout ?? "";
        } else {
          return {
            receiptRef,
            coverage: "partial",
            matches: "none",
            candidateFiles: [],
            candidateHits: [],
            reasons: [`RG_EXEC_ERROR:${String(err.code ?? err)}`],
          };
        }
      }

      const hits: BridgeCandidateHit[] = [];
      const files = new Set<string>();
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line) as {
          type?: string;
          data?: {
            path?: { text?: string };
            line_number?: number;
            lines?: { text?: string };
            submatches?: Array<{ start?: number }>;
          };
        };
        if (parsed.type !== "match" || !parsed.data?.path?.text) continue;
        const absFile = resolve(repoRoot, parsed.data.path.text);
        const relFile = relative(repoRoot, absFile);
        if (!isSupportedLanguageFile(relFile, options.language)) continue;
        files.add(relFile);
        const submatches = Array.isArray(parsed.data.submatches) && parsed.data.submatches.length > 0
          ? parsed.data.submatches
          : [{ start: 0 }];
        const snippet = (parsed.data.lines?.text ?? "").trim();
        for (const sub of submatches) {
          hits.push({
            file: relFile,
            line: parsed.data.line_number ?? 1,
            column: (sub.start ?? 0) + 1,
            snippet,
          });
        }
      }

      const rankedFiles = [...files].sort((a, b) => {
        const aDecl = hits.some(h => h.file === a && snippetLooksLikeDeclaration(h.snippet ?? "", symbol)) ? 0 : 1;
        const bDecl = hits.some(h => h.file === b && snippetLooksLikeDeclaration(h.snippet ?? "", symbol)) ? 0 : 1;
        if (aDecl !== bDecl) return aDecl - bDecl;
        const aTsx = a.toLowerCase().endsWith(".tsx") ? 1 : 0;
        const bTsx = b.toLowerCase().endsWith(".tsx") ? 1 : 0;
        if (aTsx !== bTsx) return aTsx - bTsx;
        return a.localeCompare(b);
      });
      // A known anchor can be the sole literal hit while its callable target lives in an authorized file.
      const pendingImports = tsjsCalls
        ? (await Promise.all(observedFiles.filter(file => files.has(file))
          .map(file => collectStaticRelativeImports(repoRoot, scopeList, file)))).flat()
        : [];

      return {
        receiptRef,
        coverage: "complete",
        matches: exitCode === 1 || hits.length === 0 ? "none" : "some",
        candidateFiles: [...new Set([...rankedFiles, ...pendingImports])],
        candidateHits: hits,
        bindingStable: true,
      };
    },

    async expandScope({
      authorizedScope,
      observedFiles,
      configFiles,
      candidateFiles,
      missingObservedDeps,
    }): Promise<BridgeExpandReceipt> {
      const receiptRef = `expand:${randomUUID()}`;
      const addedFiles: string[] = [];
      const addedConfigFiles: string[] = [];
      const inventory = await referenceInventory?.();

      if (missingObservedDeps.length > 0) {
        for (const dep of missingObservedDeps) {
          if (!observedFiles.includes(dep) && (await fileExists(resolve(repoRoot, dep)))) {
            addedFiles.push(dep);
          }
        }
      } else {
        const completeInventory = inventory?.gap === null;
        const remaining = (completeInventory ? inventory.files : candidateFiles).filter(file => !observedFiles.includes(file));
        const toAdd = (completeInventory || options.language === "rust" || (!includeReferences && queryKind === "symbols"))
          ? remaining
          : remaining.slice(0, 1);
        for (const nextFile of toAdd) {
          if (await fileExists(resolve(repoRoot, nextFile))) {
            addedFiles.push(nextFile);
            if (tsjsCalls) {
              const imported = await collectStaticRelativeImports(repoRoot, configuredScopes ?? [authorizedScope], nextFile);
              for (const dep of imported) {
                if (!observedFiles.includes(dep) && !addedFiles.includes(dep)) {
                  addedFiles.push(dep);
                }
              }
            }
          }
        }
      }

      if (options.language === "ts" || (inventory?.gap === null && inventory.files.length >= 3)) {
        for (const file of addedFiles) {
          const foundConfigs = await findNearestConfigFiles(repoRoot, file);
          for (const cfg of foundConfigs) {
            if (!configFiles.includes(cfg) && !addedConfigFiles.includes(cfg)) {
              addedConfigFiles.push(cfg);
            }
          }
        }
      }

      const nextObserved = [...new Set([...observedFiles, ...addedFiles])];
      const remainingCandidateFiles = candidateFiles.filter(file => !nextObserved.includes(file));
      return {
        receiptRef,
        addedFiles,
        addedConfigFiles,
        anchorKnown: nextObserved.length > 0,
        scopeReadyForVerify: nextObserved.length > 0,
        moreExpandableCandidates: remainingCandidateFiles.length > 0,
        remainingCandidateFiles,
        bindingStable: true,
      };
    },

    async verify({ authorizedScope, symbol, resultMode, observedFiles, configFiles, candidateHits }): Promise<BridgeVerifyReceipt> {
      const receiptRef = `verify:${randomUUID()}`;
      const invocations: BridgeVerificationInvocation[] | undefined = options.captureVerificationReceipts ? [] : undefined;
      const execute: VerifyCli = (args, scopeArgs) => execNnCodeJson(args, scopeArgs, invocations);
      const inventory = await referenceInventory?.();
      const finish = async (receipt: BridgeVerifyReceipt): Promise<BridgeVerifyReceipt> => {
        const captured = invocations === undefined ? receipt : { ...receipt, invocations };
        if (inventory === undefined) return captured;
        const unseen = inventory.gap === null ? inventory.files.filter(file => !observedFiles.includes(file)) : [];
        const latest = inventory.gap === null && unseen.length === 0 && receipt.status === "achieved"
          ? await referenceInventory?.()
          : undefined;
        const changed = latest !== undefined && (latest.files.length !== inventory.files.length
          || latest.files.some((file, index) => file !== inventory.files[index]));
        const gap = inventory.gap ?? latest?.gap ?? (changed ? "REFERENCE_SCOPE_CHANGED" : null)
          ?? (unseen.length > 0 ? "REFERENCE_SCOPE_UNOBSERVED" : null);
        if (gap === null) return captured;
        return { ...captured, status: "incomplete", scopeClosureComplete: false, outcome: "unknown",
          gaps: [...receipt.gaps, { code: gap, reason: gap }], reasons: [...(receipt.reasons ?? []), gap],
          missingObservedDeps: [...receipt.missingObservedDeps, ...unseen], unrecoverableGap: unseen.length === 0 };
      };

      if (queryKind === "calls" || queryKind === "value-flow") {
        const single = queryKind === "calls"
          ? await runCallsVerify(execute, symbol, resultMode, observedFiles, configFiles, candidateHits)
          : await runValueFlowVerify(execute, symbol, resultMode, observedFiles, configFiles, candidateHits);
        const hasPayload = single.edges.length > 0 || single.flowNodes.length > 0 || single.declarations.length > 0;
        const verifiedEntities = hasPayload
          ? [{
            files: observedFiles,
            verificationBackends: [single.verificationBackend],
            ...(single.edges.length > 0 ? { edges: single.edges } : {}),
            ...(single.flowNodes.length > 0 ? { flowNodes: single.flowNodes } : {}),
            ...(single.declarations.length > 0 ? { declarations: single.declarations } : {}),
          }]
          : [];
        return finish({
          receiptRef,
          status: single.achieved ? "achieved" : "incomplete",
          outcome: single.outcome,
          verifiedEntities,
          gaps: single.gaps,
          missingObservedDeps: single.missingObservedDeps,
          unrecoverableGap: !single.achieved && single.missingObservedDeps.length === 0,
          scopeClosureComplete: single.achieved && single.gaps.length === 0,
          remainingCandidateFiles: [],
          bindingStable: true,
          reasons: single.reasons,
        });
      }

      if (options.language === "rust") {
        const perFileResults = await Promise.all(observedFiles.map(async file => {
          const primary = await runSingleSymbolVerify(execute, symbol, "all", [file], []);
          const fallbackEligible = !primary.achieved
            && !includeReferences
            && primary.gaps.length > 0
            && primary.gaps.every(g => RUST_ELIGIBILITY_FALLBACK_CODES.has(g.code));
          if (fallbackEligible) {
            return verifyRustDeclarationsWithRustcAst(repoRoot, file, symbol);
          }
          return primary;
        }));
        return finish(combineSymbolVerification(receiptRef, observedFiles, perFileResults));
      }

      const tsjsDeclarationsOnly = !includeReferences && (options.language === "ts" || options.language === "js");
      const useDirectoryDeclarationScope = tsjsDeclarationsOnly
        && observedFiles.length > 1
        && (!configuredScopes || configuredScopes.length === 1);
      const scopeArgs = useDirectoryDeclarationScope ? [authorizedScope] : observedFiles;

      const hasTsx = options.language === "ts" && observedFiles.some(f => f.toLowerCase().endsWith(".tsx"));
      if (tsjsDeclarationsOnly && (hasTsx || scopeArgs.length > 1)) {
        const results: SingleFileVerifyOutcome[] = [];
        const parallelFiles = 4;
        for (let start = 0; start < observedFiles.length; start += parallelFiles) {
          const files = observedFiles.slice(start, start + parallelFiles);
          const batch = await Promise.all(files.map(file => file.toLowerCase().endsWith(".tsx")
            ? verifyTsxDeclarationsWithTsAst(repoRoot, file, symbol)
            : runSingleSymbolVerify(execute, symbol, resultMode, [file], [])));
          results.push(...batch);
        }
        return finish(combineSymbolVerification(receiptRef, observedFiles, results));
      }
      if (hasTsx) {
        const tsxFiles = observedFiles.filter(f => f.toLowerCase().endsWith(".tsx"));
        const nonTsxFiles = observedFiles.filter(f => !f.toLowerCase().endsWith(".tsx"));
        const tsxResults = await Promise.all(tsxFiles.map(f => verifyTsxDeclarationsWithTsAst(repoRoot, f, symbol)));
        const nonTsxResult = nonTsxFiles.length > 0
          ? await runSingleSymbolVerify(execute, symbol, resultMode, nonTsxFiles, configFiles)
          : null;
        const allDecls = [...tsxResults.flatMap(r => r.declarations), ...(nonTsxResult?.declarations ?? [])];
        const allRefs = nonTsxResult?.references ?? [];
        const gaps = [
          ...tsxResults.flatMap(result => result.gaps),
          ...(nonTsxResult?.gaps ?? []),
          ...(includeReferences ? tsxFiles.map(f => ({
            code: "REFERENCE_SOURCE_EXTENSION_UNSUPPORTED",
            file: f,
            reason: "TSX declarations verified via TypeScript AST; reference closure unsupported for .tsx",
          })) : []),
        ];
        const achieved = gaps.length === 0 && (nonTsxResult === null || nonTsxResult.achieved);
        const backends = ["typescript_tsx_ast", ...(nonTsxResult ? [nonTsxResult.verificationBackend] : [])];
        const verifiedEntities = (allDecls.length > 0 || allRefs.length > 0)
          ? [{ files: observedFiles, verificationBackends: backends, declarations: allDecls, references: allRefs }]
          : [];
        return finish({
          receiptRef,
          status: achieved ? "achieved" : "incomplete",
          outcome: achieved ? (allDecls.length > 0 ? "found" : "not_found") : "unknown",
          verifiedEntities,
          gaps,
          missingObservedDeps: nonTsxResult?.missingObservedDeps ?? [],
          unrecoverableGap: !achieved && (nonTsxResult?.missingObservedDeps.length ?? 0) === 0,
          scopeClosureComplete: achieved && gaps.length === 0,
          remainingCandidateFiles: [],
          bindingStable: true,
          reasons: gaps.map(g => g.code),
        });
      }

      // Named declaration queries accept a single source scope and discover their own context.
      const single = await runSingleSymbolVerify(execute, symbol, resultMode, scopeArgs, tsjsDeclarationsOnly ? [] : configFiles);

      let enrichedDecls = single.declarations;
      const backends = [single.verificationBackend];
      if (!single.achieved && includeReferences
        && (options.language === "js" || options.language === "ts")
        && enrichedDecls.length === 0
        && single.gaps.some(g => g.code === "reference_census_unconfirmed")) {
        const declModelPkg = selectSymbolModelPackage(modelsDir, options.language, false);
        const declArgs = [
          "symbols", "--repo", repoRoot, "--language", options.language, "--symbol", symbol,
          "--result-mode", "all", "--model-package", declModelPkg, "--no-log",
          ...observedFiles.flatMap(f => ["--scope", f]),
          ...configFiles.flatMap(c => ["--scope", c]),
        ];
        const declaration = await execute(declArgs, observedFiles);
        if (declaration.achieved && declaration.declarations.length > 0) {
          enrichedDecls = declaration.declarations;
          backends.push("tsjs.symbols.declaration-witness");
        }
      }

      const verifiedEntities = (enrichedDecls.length > 0 || single.references.length > 0)
        ? [{ files: observedFiles, verificationBackends: backends, declarations: enrichedDecls, references: single.references }]
        : [];

      return finish({
        receiptRef,
        status: single.achieved ? "achieved" : "incomplete",
        outcome: single.outcome,
        verifiedEntities,
        gaps: single.gaps,
        missingObservedDeps: single.missingObservedDeps,
        unrecoverableGap: !single.achieved && single.missingObservedDeps.length === 0,
        scopeClosureComplete: single.achieved && single.gaps.length === 0,
        remainingCandidateFiles: [],
        bindingStable: true,
        reasons: single.reasons,
      });
    },
  };
}
