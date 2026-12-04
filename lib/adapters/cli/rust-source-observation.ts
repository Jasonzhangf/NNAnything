import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { createReadOnlyCliFilesystemSandbox, DEFAULT_READ_ONLY_SESSION_ID } from "./filesystem-sandbox.js";
import { observeRetainedRustSyntax } from "./rust-symbol-table-adapter.js";

const sourceByteLimit = 1024 * 1024;

type RustSyntaxObservation = Extract<Awaited<ReturnType<typeof observeRetainedRustSyntax>>, { status: "observed" }>;

export async function observeRustSource(repo: string, file: string,
  inspect?: (source: RustSyntaxObservation, receipt: string) => void) {
  const sandbox = await createReadOnlyCliFilesystemSandbox({ root: repo });
  const schema = "nnanything.nn-code.rust-source-observation.v1";
  const trace = { backend: "rustc_ast_unpretty", semanticBinding: false, reads: [] as {
    runId: string; file: string; bytesRead: number; complete: boolean; identity: object;
  }[] };
  try {
    const session = sandbox.bindSession(DEFAULT_READ_ONLY_SESSION_ID);
    const ref = await sandbox.bindFile(session, file);
    const configuredPath = resolve(repo, file);
    if (ref.absolutePath !== configuredPath) return { schema, status: "incomplete", reasonCode: "RUST_SOURCE_SYMLINK_SCOPE",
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
      return { schema, status: "incomplete", reasonCode: initial.reason, trace: { ...trace, stoppedAt: "source_read",
        failureReceipt: initial.runId } };
    }
    if (!initial.complete) return { schema, status: "incomplete", reasonCode: "RUST_SOURCE_BYTE_LIMIT_EXCEEDED",
      trace: { ...trace, stoppedAt: "source_read" } };
    const observed = await observeRetainedRustSyntax(file, initial.bytes, "2021");
    if (observed.status !== "observed") {
      return { schema, status: "incomplete", reasonCode: "RUST_AST_OBSERVATION_FAILED", trace: { ...trace,
        sourceReceipt: initial.runId, stoppedAt: "parse", diagnostic: observed.reason } };
    }
    inspect?.(observed, initial.runId);
    const latest = await read();
    if (latest.status !== "read" || !latest.complete || !latest.bytes.equals(initial.bytes)
      || !await realpath(configuredPath).then(path => path === ref.absolutePath, () => false)) {
      return { schema, status: "incomplete", reasonCode: "SOURCE_NOT_CURRENT", trace: { ...trace, stoppedAt: "freshness",
        sourceReceipt: initial.runId, freshnessReceipt: latest.runId } };
    }
    return { schema, ...observed, trace: { ...trace, stoppedAt: "observation", sourceReceipt: initial.runId,
      freshnessReceipt: latest.runId } };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "RUST_OBSERVATION_FAILED";
    return { schema, status: "incomplete", reasonCode: code, trace: { ...trace, stoppedAt: "observation" } };
  } finally {
    await sandbox.cleanup();
  }
}
