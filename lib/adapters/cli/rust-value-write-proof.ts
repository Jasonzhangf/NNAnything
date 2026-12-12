import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RustByteSpan } from "./rust-body-syntax.js";
import { rustIdentifierName } from "./rust-source-observation.js";
import type { PathEvent, ValueEvent } from "./rust-value-observation.js";

type Declaration = Extract<ValueEvent, { kind: "initializer" }>;
type Assignment = Extract<ValueEvent, { kind: "ordinary_assignment" }>;
export type ValueWrite = Declaration | Assignment;

function spanKey(span: RustByteSpan): string {
  return JSON.stringify([span.startByte, span.endByte]);
}

function contains(block: RustByteSpan, position: RustByteSpan): boolean {
  return block.startByte <= position.startByte && position.endByte <= block.endByte;
}

export function rustValueWriteFacts(events: readonly ValueEvent[], anchor: Pick<PathEvent, "spelling">) {
  const name = rustIdentifierName(anchor.spelling);
  const patterns = new Set(events.flatMap(event => event.kind === "local_pattern" && rustIdentifierName(event.spelling) === name
    ? [spanKey(event.patternSpan)] : []));
  const assignees = new Set(events.filter(event => event.kind === "bare_path" && event.role === "assignee_syntax"
    && rustIdentifierName(event.spelling) === name).map(event => spanKey(event.span)));
  const declarations = events.filter((event): event is Declaration => event.kind === "initializer" && patterns.has(spanKey(event.patternSpan)));
  const assignments = events.filter((event): event is Assignment => event.kind === "ordinary_assignment" && assignees.has(spanKey(event.assigneeSpan)));
  const writes = events.filter((event): event is ValueWrite => event.kind === "initializer" ? event.rhsSpan !== null && declarations.includes(event)
    : event.kind === "ordinary_assignment" && assignments.includes(event));
  return { declarations, writes };
}

export function verifyRustSelectedWrite(selected: ValueWrite, writes: readonly ValueWrite[], declarations: readonly Declaration[], read: PathEvent) {
  function bindingAt(span: RustByteSpan) {
    return declarations.filter(declaration => declaration.span.endByte <= span.startByte && contains(declaration.blockSpan, span))
      .sort((left, right) => right.blockSpan.startByte - left.blockSpan.startByte || right.span.endByte - left.span.endByte)[0];
  }
  function writeBinding(write: ValueWrite) {
    return write.kind === "initializer" ? write : bindingAt(write.assigneeSpan);
  }
  const binding = bindingAt(read.span);
  if (!binding || selected.span.endByte > read.span.startByte || writeBinding(selected) !== binding) return false;
  return !writes.some(write => write.span.endByte > selected.span.endByte && write.span.endByte <= read.span.startByte
    && writeBinding(write) === binding);
}

export function canCheckRustValueCrate(lines: readonly string[]): boolean {
  return lines.every(line => {
    const field = line.trimStart();
    if (field === "Item {") return line === "        Item {";
    if (field.startsWith("attrs:")) return field === "attrs: [],";
    return !/^kind: (?:MacCall|MacroDef|Mod|ExternCrate|GlobalAsm)\b/u.test(field);
  });
}

export async function checkRustRetainedWriteLegality(rustc: string, bytes: Buffer): Promise<{ legal: boolean; diagnosticCode: string | null }> {
  const directory = await mkdtemp(join(tmpdir(), "nn-rust-value-verifier-"));
  try {
    return await new Promise(resolve => {
      const command = execFile(rustc, ["--edition=2021", "--crate-type=lib", "--crate-name", "nn_value_verify",
        "--emit=metadata", "-o", join(directory, "value.rmeta"), "-"],
      { cwd: directory, timeout: 5000, maxBuffer: 65536 }, (error, _out, stderr) => {
        const diagnosticCode = error ? /^error\[(E\d{4})\]/mu.exec(stderr)?.[1] ?? "RUST_VALUE_COMPILER_REJECTED" : null;
        resolve({ legal: !error, diagnosticCode });
      });
      command.stdin?.on("error", () => undefined);
      command.stdin?.end(bytes);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
