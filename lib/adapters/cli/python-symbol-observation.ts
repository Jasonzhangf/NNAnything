import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { observePythonSyntax } from "./python-symbol-table-adapter.js";
import type { PythonOccurrence, PythonSyntaxFacts } from "./python-source-facts.js";
import { repoRelative } from "./source-path.js";

const fileLimit = 32;
const byteLimit = 1024 * 1024;
const lexicalGapKinds = new Set([
  "global_directive_unadmitted", "nonlocal_directive_unadmitted", "pattern_binding_unadmitted",
  "exception_binding_unadmitted", "wildcard_import", "type_alias_unadmitted",
]);

type Query =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "reference"; readonly file: string; readonly line: number; readonly column: number };
export type PythonSymbolRequest = {
  readonly repo: string;
  readonly files: readonly string[];
  readonly mode: "one" | "all";
  readonly query: Query;
};
type PhysicalFile = {
  readonly path: string;
  readonly device: string;
  readonly inode: string;
  readonly bytes: number;
  readonly modifiedNs: string;
  readonly changedNs: string;
};
type SourceReceipt =
  | { file: string; status: "unread" }
  | { file: string; ref: string; status: "read_failed"; reason: string }
  | { file: string; ref: string; status: "parse_failed" | "parser_failed"; physical: PhysicalFile; reason: string; toolchain?: string }
  | { file: string; ref: string; status: "observed"; physical: PhysicalFile; encoding: string; toolchain: string; facts: PythonSyntaxFacts };
export type ObservedPythonSource = Extract<SourceReceipt, { status: "observed" }>;
export type PythonOccurrenceRef = { file: string; receiptRef: string; occurrence: PythonOccurrence };

class SourceFailure extends Error {}

async function readScopedSource(root: string, file: string) {
  const absolute = resolve(root, file);
  const expected = await lstat(absolute, { bigint: true });
  if (!expected.isFile() || await realpath(absolute) !== absolute) {
    throw new SourceFailure("source_not_regular_physical_file");
  }
  const isExpected = (row: typeof expected) => row.isFile() && row.dev === expected.dev && row.ino === expected.ino
    && row.size === expected.size && row.mtimeNs === expected.mtimeNs && row.ctimeNs === expected.ctimeNs;
  if (expected.size > byteLimit) throw new SourceFailure("source_byte_limit_exceeded");
  const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!isExpected(await handle.stat({ bigint: true })) || await realpath(absolute) !== absolute) {
      throw new SourceFailure("source_identity_changed");
    }
    const chunks: Buffer[] = [];
    for await (const chunk of handle.createReadStream({ start: 0, end: byteLimit, autoClose: false })) chunks.push(chunk);
    const source = Buffer.concat(chunks);
    if (source.length > byteLimit) throw new SourceFailure("source_byte_limit_exceeded");
    if (BigInt(source.length) !== expected.size || !isExpected(await handle.stat({ bigint: true }))
      || await realpath(absolute) !== absolute || !isExpected(await lstat(absolute, { bigint: true }))) {
      throw new SourceFailure("source_identity_changed");
    }
    return { source, physical: {
      path: file, device: String(expected.dev), inode: String(expected.ino), bytes: source.length,
      modifiedNs: String(expected.mtimeNs), changedNs: String(expected.ctimeNs),
    } };
  } finally {
    await handle.close();
  }
}

async function observeFile(
  reader: (file: string) => ReturnType<typeof readScopedSource>, file: string, ref: string, retain: (source: Buffer) => void,
): Promise<SourceReceipt> {
  let read;
  try {
    read = await reader(file);
  } catch (error) {
    const reason = error instanceof SourceFailure ? error.message : (error as NodeJS.ErrnoException).code ?? "source_read_failed";
    return { file, ref, status: "read_failed", reason };
  }
  const { source, physical } = read;
  retain(source);
  try {
    const parsed = await observePythonSyntax(source, file);
    if (!parsed.ok) return { file, ref, status: "parse_failed", physical, reason: parsed.error, toolchain: parsed.toolchain };
    return { file, ref, status: "observed", physical, encoding: parsed.encoding, toolchain: parsed.toolchain, facts: parsed.facts };
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? "python_observation_failed";
    return { file, ref, status: "parser_failed", physical, reason };
  }
}

function importSource(imp: PythonSyntaxFacts["imports"][number], receipts: readonly SourceReceipt[]) {
  // Only generate a module-source hint from an explicit, ordinary absolute
  // from-import. Presence does not establish Python import resolution.
  if (!imp.fromImport || imp.level !== 0 || !/^[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(imp.module) || imp.importedName === "*") {
    return { state: "import_form_unresolved" } as const;
  }
  const modulePaths = new Set([`${imp.module}.py`, `${imp.module}/__init__.py`]);
  const compatible = receipts.filter(receipt => modulePaths.has(receipt.file));
  if (compatible.length > 1) return { state: "competing_sources", files: compatible.map(receipt => receipt.file) } as const;
  const receipt = compatible[0];
  if (receipt === undefined) return { state: "source_unresolved" } as const;
  if (receipt.status === "unread") return { state: "authorized_unread", file: receipt.file } as const;
  if (receipt.status !== "observed") return { state: "source_failed", file: receipt.file, receiptRef: receipt.ref } as const;
  return { state: "observed_source", file: receipt.file, receiptRef: receipt.ref } as const;
}

function observedOccurrence(receipt: ObservedPythonSource, occurrence: PythonOccurrence): PythonOccurrenceRef {
  return { file: receipt.file, receiptRef: receipt.ref, occurrence };
}

export async function createPythonSourceSession(request: PythonSymbolRequest, sourceReader?: (file: string) => ReturnType<typeof readScopedSource>) {
  const { files, query } = request;
  const root = await realpath(request.repo);
  const explicitPythonFile = (file: string) =>
    !isAbsolute(file) && file.endsWith(".py") && repoRelative(root, resolve(root, file)) === file;
  const scope = new Set(files);
  const invalidAnchor = query.kind === "reference" && (!scope.has(query.file)
    || !Number.isSafeInteger(query.line) || query.line < 1 || !Number.isSafeInteger(query.column) || query.column < 1);
  if (!files.length || files.length > fileLimit || scope.size !== files.length || !files.every(explicitPythonFile) || invalidAnchor) {
    return null;
  }
  const requestRef: string = randomUUID();
  const retained = new Map<string, Buffer>();
  const receipts: SourceReceipt[] = files.map(file => ({ file, status: "unread" }));
  const reader = sourceReader ?? ((file: string) => readScopedSource(root, file));
  return {
    requestRef, receipts, retained,
    async read(file: string) {
      const index = receipts.findIndex(receipt => receipt.file === file && receipt.status === "unread");
      if (index === -1) throw new TypeError("Python read needs an unused explicit file grant");
      const ref = JSON.stringify([requestRef, file]);
      const receipt = await observeFile(reader, file, ref, source => retained.set(ref, source));
      receipts[index] = receipt;
      return receipt;
    },
    async freshness(receipt: ObservedPythonSource) {
      const result = { receiptRef: receipt.ref, file: receipt.file };
      try {
        const current = await reader(receipt.file);
        const { device, inode } = receipt.physical;
        const matches = current.physical.device === device && current.physical.inode === inode
          && current.source.equals(retained.get(receipt.ref)!);
        return { ...result, status: matches ? "current" as const : "stale" as const, physical: current.physical };
      } catch (error) {
        return { ...result, status: "unavailable" as const, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export type PythonSourceSession = NonNullable<Awaited<ReturnType<typeof createPythonSourceSession>>>;

export const pythonCoordinates = {
  line: "one-based", utf8ByteColumn: "zero-based", codePointColumn: "one-based", utf16Column: "one-based",
} as const;

export async function observePythonSymbols(request: PythonSymbolRequest & { readonly readFiles: readonly string[] }) {
  const { files, readFiles, query, mode } = request;
  const selectedReads = new Set(readFiles);
  const invalidName = query.kind === "name" && !/^[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(query.name);
  const report = {
    schema: "nnanything.nn-code.python-symbol-observation.v1", status: "rejected",
    query, mode, trace: { backend: "python3_ast", semanticBinding: false, coordinateSystem: pythonCoordinates },
  } as const;
  const session = await createPythonSourceSession(request);
  if (!session || selectedReads.size !== readFiles.length || readFiles.some(file => !files.includes(file)) || invalidName) {
    return { ...report, reasonCode: "PYTHON_OBSERVATION_REQUEST_INVALID" };
  }

  for (const file of files) {
    if (selectedReads.has(file)) await session.read(file);
  }
  const { receipts, requestRef } = session;
  const projected = projectPythonSymbols(query, receipts);
  const { localCandidates: _localCandidates, ...evidence } = projected;
  return { ...report, ...evidence, requestRef, trace: { ...report.trace, reads: receipts } };
}

export function projectPythonSymbols(query: Query, receipts: readonly SourceReceipt[], normalizedName?: string) {
  const observed = receipts.filter((receipt): receipt is ObservedPythonSource => receipt.status === "observed");
  const imports = observed.flatMap(receipt => receipt.facts.imports.map(item => ({
    ...item, file: receipt.file, receiptRef: receipt.ref, sourceHint: importSource(item, receipts),
  })));
  const anchorFile = query.kind === "reference" ? observed.find(receipt => receipt.file === query.file) : undefined;
  const anchors = query.kind === "reference" ? anchorFile?.facts.occurrences.filter(item => item.kind === "read"
    && item.span.start.line === query.line && item.span.start.codePointColumn === query.column) ?? [] : [];
  const anchor = anchors.length === 1 && anchorFile !== undefined ? observedOccurrence(anchorFile, anchors[0]!) : null;
  const lexicalScopes = new Set<number>();
  if (anchor !== null && anchorFile !== undefined) {
    let id: number | null = anchor.occurrence.scope;
    while (id !== null) {
      const current: PythonSyntaxFacts["scopes"][number] = anchorFile.facts.scopes[id]!;
      if (current.kind === "unadmitted" || current.kind === "async_function") {
        lexicalScopes.clear();
        break;
      }
      lexicalScopes.add(id);
      id = current.parent;
    }
  }
  const name = query.kind === "name" ? normalizedName ?? query.name.normalize("NFKC") : anchor?.occurrence.name;
  const lexicalGaps = anchorFile?.facts.gaps.filter(gap => lexicalScopes.has(gap.scope)
    && lexicalGapKinds.has(gap.kind) && (gap.names === undefined || (name !== undefined && gap.names.includes(name)))) ?? [];
  const localCandidates = (query.kind === "name" ? observed : anchorFile === undefined || lexicalGaps.length ? [] : [anchorFile])
    .flatMap(receipt => receipt.facts.occurrences
      .filter(item => item.name === name && item.kind !== "read" && item.kind !== "delete"
        && (query.kind === "name" || lexicalScopes.has(item.scope)))
      .map(item => ({
        kind: query.kind === "name" ? "declaration" : "lexical_binding",
        candidateRef: JSON.stringify([receipt.ref, item.id]),
        declaration: observedOccurrence(receipt, item), reference: anchor,
      })));
  const aliasCandidates = [];
  const aliasObligations = [];
  if (anchor !== null) {
    for (const { declaration: via } of localCandidates) {
      if (via.occurrence.kind !== "import") continue;
      const syntax = imports.find(imp => imp.receiptRef === via.receiptRef && imp.occurrence === via.occurrence.id);
      if (syntax === undefined) continue;
      if (syntax.sourceHint.state !== "observed_source") {
        aliasObligations.push({ via, module: syntax.module, state: syntax.sourceHint.state });
        continue;
      }
      const target = observed.find(receipt => receipt.file === syntax.sourceHint.file)!;
      const possible = target.facts.occurrences.filter(item => item.scope === 0 && item.name === syntax.importedName
        && item.kind !== "read" && item.kind !== "delete");
      if (possible.length === 0) {
        aliasObligations.push({ via, module: syntax.module, state: "declaration_unobserved", receiptRef: target.ref });
        continue;
      }
      for (const item of possible) {
        aliasCandidates.push({
          kind: "static_import_binding", candidateRef: JSON.stringify([via.receiptRef, via.occurrence.id, target.ref, item.id]),
          reference: anchor, via, declaration: observedOccurrence(target, item),
          evidenceRefs: [via.receiptRef, target.ref],
        });
      }
    }
  }
  const unread = receipts.filter(receipt => receipt.status === "unread").map(receipt => receipt.file);
  const failed = receipts.filter(receipt => receipt.status !== "observed" && receipt.status !== "unread").map(receipt => receipt.file);
  const reasons = [
    ...(unread.length ? ["source_unread"] : []),
    ...(failed.length ? ["source_observation_failed"] : []),
    ...(query.kind === "reference" && anchor === null ? ["reference_at_position_unobserved"] : []),
    ...(anchor !== null && lexicalScopes.size === 0 ? ["reference_scope_unadmitted"] : []),
    ...(lexicalGaps.length ? ["lexical_scope_unresolved"] : []),
  ];
  return {
    status: reasons.length ? "incomplete" as const : "observed" as const, reasons,
    coverage: { scopeReadComplete: !unread.length && !failed.length, unread, failed },
    anchor, imports, localCandidates, candidates: [...localCandidates, ...aliasCandidates], lexicalGaps, aliasObligations,
  };
}
