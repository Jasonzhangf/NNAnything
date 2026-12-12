import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import type { RustSymbolRecord } from "../../filters/rust-symbol-table-policy.js";
import { observeRustSource, type RustSyntaxObservation } from "./rust-source-observation.js";
import { parseSpanLine } from "./rust-symbol-table-adapter.js";

export type RustByteSpan = NonNullable<ReturnType<typeof parseSpanLine>> & { startByte: number; endByte: number };
export type RustAstLine = { text: string; indent: number; children: RustAstLine[] };

export async function stableRustc(): Promise<string> {
  const cargoHome = process.env.CARGO_HOME ?? resolve(homedir(), ".cargo");
  if (!isAbsolute(cargoHome)) throw new TypeError("CARGO_HOME must be absolute");
  const { stdout } = await promisify(execFile)(resolve(cargoHome, "bin", "rustup"),
    ["which", "--toolchain", "stable", "rustc"], { cwd: homedir(), timeout: 3000, maxBuffer: 16384 });
  const bin = stdout.trim();
  if (!isAbsolute(bin)) throw new TypeError("rustup did not return an absolute rustc path");
  return realpath(bin);
}

export function makeTree(lines: readonly string[], itemIndex: number): RustAstLine | undefined {
  const stack: RustAstLine[] = [];
  let seen = 0;
  for (const line of lines) {
    if (line === "        Item {") {
      if (stack.length) break;
      if (seen++ === itemIndex) stack.push({ text: "Item {", indent: 8, children: [] });
      continue;
    }
    if (!stack.length) continue;
    const text = line.trim();
    if (!text) continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= 8) return indent === 8 && text === "}," ? stack[0] : undefined;
    while (stack.length > 1 && stack.at(-1)!.indent >= indent) stack.pop();
    if (stack.length >= 256) {
      const container = stack.at(-1)!;
      if (container.children.at(-1)?.text !== "<observation-limit>") {
        container.children.push({ text: "<observation-limit>", indent, children: [] });
      }
      continue;
    }
    const node = { text, indent, children: [] };
    stack.at(-1)!.children.push(node);
    stack.push(node);
  }
  return undefined;
}

export function child(node: RustAstLine | undefined, text: string): RustAstLine | undefined {
  return node?.children.find(line => line.text.startsWith(text));
}

export function rustPathShape(pathKind: RustAstLine | undefined) {
  const path = child(pathKind, "Path {");
  const segments = child(path, "segments:")?.children.filter(segment => segment.text === "PathSegment {") ?? [];
  const single = pathKind?.children[0]?.text === "None," && segments.length === 1;
  const plain = single && child(segments[0], "args:")?.text === "args: None,";
  return { path, segment: segments[0], single, plain };
}

export function sourceRanges(bytes: Buffer) {
  const starts = [bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0];
  for (let offset = 0; offset < bytes.length; offset++) {
    if (bytes[offset] === 10) starts.push(offset + 1);
  }
  const columns = new Map<number, number[]>();
  function point(line: number, column: number): number | undefined {
    if (line < 1 || line > starts.length || column < 1) return undefined;
    let offsets = columns.get(line);
    if (!offsets) {
      const start = starts[line - 1]!;
      const next = starts[line];
      const end = next === undefined ? bytes.length : bytes[next - 2] === 13 ? next - 2 : next - 1;
      offsets = [start];
      for (let index = start; index < end; index++) {
        if (index + 1 === end || (bytes[index + 1]! & 0xc0) !== 0x80) offsets.push(index + 1);
      }
      columns.set(line, offsets);
    }
    return offsets[column - 1];
  }
  function range(node: RustAstLine | undefined): RustByteSpan | null {
    const text = child(node, "span: ")?.text ?? "";
    if (!/^span: <anon>:.*\(#0\),?$/u.test(text)) return null;
    const span = parseSpanLine(text);
    if (!span) return null;
    const startByte = point(span.startLine, span.startCol);
    const endByte = point(span.endLine, span.endCol);
    return startByte === undefined || endByte === undefined || startByte >= endByte ? null : { ...span, startByte, endByte };
  }
  return { point, range };
}

export function rustFunctionBody(source: RustSyntaxObservation, lines: readonly string[], symbol: RustSymbolRecord,
  range: ReturnType<typeof sourceRanges>["range"]) {
  const itemIndex = source.sourceLayout.topLevelItems.findIndex(item => item.name === symbol.name
    && item.span?.startLine === symbol.declSpan.startLine && item.span.startCol === symbol.declSpan.startCol);
  const item = makeTree(lines, itemIndex);
  const functionNode = child(child(item, "kind: Fn("), "Fn {");
  const body = child(child(functionNode, "body: Some("), "Block {");
  const declarationSpan = range(item);
  const bodySpan = range(body);
  if (!declarationSpan || !bodySpan || !body || bodySpan.startByte < declarationSpan.startByte
    || bodySpan.endByte > declarationSpan.endByte) return null;
  return { declarationSpan, bodySpan, body, functionNode };
}

export async function observeRustBodySyntax(repo: string, file: string,
  project: (source: RustSyntaxObservation, receipt: string, bytes: Buffer, lines: readonly string[], rustc: string) => void | Promise<void>) {
  const initialTrace = { semanticBinding: false, sourceReceipt: null, freshnessReceipt: null, reads: [] } as const;
  const root = await realpath(repo).then(async path => (await stat(path)).isDirectory() ? path : null).catch(() => null);
  if (!root) return { status: "incomplete" as const, reasonCode: "RUST_CALL_SOURCE_ROOT_UNAVAILABLE",
    trace: { ...initialTrace, stoppedAt: "source_binding" } };
  const rustcBin = await stableRustc().catch(() => null);
  if (!rustcBin) return { status: "incomplete" as const, reasonCode: "RUST_CALL_TOOLCHAIN_UNAVAILABLE",
    trace: { ...initialTrace, stoppedAt: "toolchain" } };
  const lines: string[] = [];
  return observeRustSource(root, file, (source, receipt, bytes) => project(source, receipt, bytes, lines, rustcBin),
    { rustcBin, observeLine: line => lines.push(line) });
}
