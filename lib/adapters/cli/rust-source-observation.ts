import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createReadOnlyCliFilesystemSandbox, DEFAULT_READ_ONLY_SESSION_ID } from "./filesystem-sandbox.js";
import { observeRetainedRustSyntax } from "./rust-symbol-table-adapter.js";

const sourceByteLimit = 1024 * 1024;

export type RustSyntaxObservation = Extract<Awaited<ReturnType<typeof observeRetainedRustSyntax>>, { status: "observed" }>;
export type RustTopLevelItem = RustSyntaxObservation["sourceLayout"]["topLevelItems"][number];

export function rustIdentifierName(spelling: string): string {
  return (spelling.startsWith("r#") ? spelling.slice(2) : spelling).normalize("NFC");
}

const plainHeader = ["constness: No,", "coroutine_kind: None,", "safety: Default,", "ext: None,"];

export function otherFunctionHeader(fields: readonly string[]): boolean | null {
  if (fields.length !== plainHeader.length
    || !plainHeader.every((expected, index) => fields[index]?.startsWith(expected.split(":")[0] + ":"))) return null;
  return !isDeepStrictEqual(fields, plainHeader);
}

export function hasOrdinaryRustFunctionHeader(item: RustTopLevelItem): boolean {
  return item.kind === "Fn" && item.span !== null
    && otherFunctionHeader(item.functionHeaderFields) === false;
}

export function isOrdinaryRustItem(item: RustTopLevelItem): boolean {
  return item.hasAttributes === false && hasOrdinaryRustFunctionHeader(item);
}

export function rustRootInventory(source: RustSyntaxObservation, eligibleItem = isOrdinaryRustItem,
  eligibleRoot = source.sourceLayout.crateHasAttributes === false) {
  const { topLevelItems, topLevelListComplete } = source.sourceLayout;
  const rootSymbols = source.symbols.filter(symbol => symbol.lexicalScope.length === 1 && symbol.lexicalScope[0] === "crate");
  const rootSymbolsBySpan = new Map(rootSymbols.map(symbol => [JSON.stringify(symbol.declSpan), symbol]));
  const missingIdentity = !topLevelListComplete || topLevelItems.some(item => {
    if (item.kind !== "Fn") return false;
    const symbol = item.span === null ? undefined : rootSymbolsBySpan.get(JSON.stringify(item.span));
    return item.name === null || symbol?.kind !== "function" || rustIdentifierName(item.name) !== rustIdentifierName(symbol.name);
  });
  const ordinaryRootScope = !missingIdentity && eligibleRoot
    && topLevelItems.length === rootSymbols.length && topLevelItems.every(eligibleItem);
  return { rootSymbols, missingIdentity, ordinaryRootScope, closedScope: ordinaryRootScope && source.macroBoundaries.length === 0 };
}

export async function observeRustSource(repo: string, file: string,
  inspect?: (source: RustSyntaxObservation, receipt: string, retainedBytes: Buffer) => void | Promise<void>,
  syntaxOptions?: Parameters<typeof observeRetainedRustSyntax>[3]) {
  const sandbox = await createReadOnlyCliFilesystemSandbox({ root: repo });
  const schema = "nnanything.nn-code.rust-source-observation.v1";
  const trace = { backend: "rustc_ast_unpretty", semanticBinding: false, reads: [] as {
    runId: string; file: string; bytesRead: number; complete: boolean; identity: object;
  }[] };
  try {
    const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
    const ref = await sandbox.bindFile(session, file);
    const configuredPath = resolve(repo, file);
    if (ref.absolutePath !== configuredPath) return { schema, status: "incomplete" as const, reasonCode: "RUST_SOURCE_SYMLINK_SCOPE",
      trace: { ...trace, stoppedAt: "source_binding" } };
    const call = { operation: "file.read", parameters: { ref, offset: 0, length: sourceByteLimit } };
    const read = async () => {
      const { execution } = await sandbox.execute(call);
      if (execution.status === "failed") {
        return { status: "read_failed" as const, reason: execution.error.code, runId: execution.runId };
      }
      if (execution.observation.kind !== "file.read") {
        return { status: "read_failed" as const, reason: "RUST_SOURCE_RECEIPT_MISMATCH", runId: execution.runId };
      }
      const { bytes, bytesRead, end_observed, size, identity } = execution.observation;
      const complete = end_observed && bytesRead === size;
      trace.reads.push({ runId: execution.runId, file, bytesRead, complete, identity });
      return { status: "read" as const, bytes: Buffer.from(bytes, "base64"), complete, runId: execution.runId };
    };
    const initial = await read();
    if (initial.status === "read_failed") {
      return { schema, status: "incomplete" as const, reasonCode: initial.reason, trace: { ...trace, stoppedAt: "source_read",
        failureReceipt: initial.runId } };
    }
    if (!initial.complete) return { schema, status: "incomplete" as const, reasonCode: "RUST_SOURCE_BYTE_LIMIT_EXCEEDED",
      trace: { ...trace, stoppedAt: "source_read" } };
    const observed = await observeRetainedRustSyntax(file, initial.bytes, "2021", syntaxOptions);
    if (observed.status !== "observed") {
      return { schema, status: "incomplete" as const, reasonCode: observed.reasonCode, trace: { ...trace,
        sourceReceipt: initial.runId, stoppedAt: "parse", diagnostic: observed.reason } };
    }
    await inspect?.(observed, initial.runId, initial.bytes);
    const latest = await read();
    if (latest.status !== "read" || !latest.complete || !latest.bytes.equals(initial.bytes)
      || !await realpath(configuredPath).then(path => path === ref.absolutePath, () => false)) {
      return { schema, status: "incomplete" as const, reasonCode: "SOURCE_NOT_CURRENT", trace: { ...trace, stoppedAt: "freshness",
        sourceReceipt: initial.runId, freshnessReceipt: latest.runId } };
    }
    return { schema, ...observed, trace: { ...trace, stoppedAt: "observation", sourceReceipt: initial.runId,
      freshnessReceipt: latest.runId } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "RUST_OBSERVATION_FAILED";
    return { schema, status: "incomplete" as const, reasonCode: code, trace: { ...trace, stoppedAt: "observation" } };
  } finally {
    await sandbox.cleanup();
  }
}
