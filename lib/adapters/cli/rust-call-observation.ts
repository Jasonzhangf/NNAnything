import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { observeRustSource, rustIdentifierName, rustRootInventory, type RustSyntaxObservation } from "./rust-source-observation.js";
import { parseSpanLine } from "./rust-symbol-table-adapter.js";

type Span = NonNullable<ReturnType<typeof parseSpanLine>> & { startByte: number; endByte: number };
type AstLine = { text: string; indent: number; children: AstLine[] };
type Binding = { spelling: string; kind: "parameter" | "pattern"; bindingSpan: Span; lexicalBlockSpan: Span; sourceReceipt: string };
type Candidate = { calleeSpelling: string; callSpan: Span; calleePathSpan: Span; lexicalBlockSpan: Span;
  bindings: readonly Binding[]; sourceReceipt: string };
type Boundary = { kind: string; span: Span | null; reasonCode: string };

const schema = "nnanything.nn-code.rust-call-observation.v1";
const incompleteBody = "RUST_CALL_BODY_OBSERVATION_INCOMPLETE";
const empty = { caller: null, candidates: [], bodyCoverage: "unassessed", boundary: null, outcome: null } as const;
const identifier = /^ident: (.+?)#0,$/u;
const patternIdentifier = /^(.+?)#0,$/u;
const conditionalExpressions = new Set(["If", "Match", "While", "ForLoop", "Loop", "TryBlock", "Try"]);
const directExpressions = new Set(["Lit", "Path", "Call", "Block", "Paren", "Ret", "Unary", "Binary",
  "Cast", "AddrOf", "Assign", "AssignOp", "Index", "Field", "Tup", "Array"]);

async function stableRustc(): Promise<string> {
  const cargoHome = process.env.CARGO_HOME ?? resolve(homedir(), ".cargo");
  if (!isAbsolute(cargoHome)) throw new TypeError("CARGO_HOME must be absolute");
  const { stdout } = await promisify(execFile)(resolve(cargoHome, "bin", "rustup"),
    ["which", "--toolchain", "stable", "rustc"], { cwd: homedir(), timeout: 3000, maxBuffer: 16384 });
  const bin = stdout.trim();
  if (!isAbsolute(bin)) throw new TypeError("rustup did not return an absolute rustc path");
  return realpath(bin);
}

function makeTree(lines: readonly string[], itemIndex: number): AstLine | undefined {
  const stack: AstLine[] = [];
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

function child(node: AstLine | undefined, text: string): AstLine | undefined {
  return node?.children.find(line => line.text.startsWith(text));
}

function sourceRanges(bytes: Buffer) {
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
  function range(node: AstLine | undefined): Span | null {
    const text = child(node, "span: ")?.text ?? "";
    if (!/^span: <anon>:.*\(#0\),?$/u.test(text)) return null;
    const span = parseSpanLine(text);
    if (!span) return null;
    const startByte = point(span.startLine, span.startCol);
    const endByte = point(span.endLine, span.endCol);
    return startByte === undefined || endByte === undefined || startByte >= endByte ? null : { ...span, startByte, endByte };
  }
  return range;
}

function projectCalls(source: RustSyntaxObservation, bytes: Buffer, lines: readonly string[], name: string, sourceReceipt: string) {
  const { rootSymbols, missingIdentity, ordinaryRootScope } = rustRootInventory(source);
  const matches = rootSymbols.filter(symbol => rustIdentifierName(symbol.name) === rustIdentifierName(name));
  const failure = (reasonCode: string) => ({ ...empty, status: "incomplete" as const, reasonCode });
  if (missingIdentity) return failure("RUST_CALLER_OBSERVATION_INCOMPLETE");
  if (matches.length > 1) return failure("RUST_CALLER_AMBIGUOUS");
  if (!ordinaryRootScope) return failure("RUST_CALLER_SCOPE_UNASSESSED");
  const symbol = matches[0];
  if (!symbol) return failure("RUST_CALLER_ABSENT");
  const itemIndex = source.sourceLayout.topLevelItems.findIndex(item => item.name === symbol.name
    && item.span?.startLine === symbol.declSpan.startLine && item.span.startCol === symbol.declSpan.startCol);
  const item = makeTree(lines, itemIndex);
  const functionNode = child(child(item, "kind: Fn("), "Fn {");
  const body = child(child(functionNode, "body: Some("), "Block {");
  const range = sourceRanges(bytes);
  const declarationSpan = range(item);
  const bodySpan = range(body);
  if (!declarationSpan || !bodySpan || !body || bodySpan.startByte < declarationSpan.startByte
    || bodySpan.endByte > declarationSpan.endByte) return failure("RUST_CALLER_OBSERVATION_INCOMPLETE");
  const caller = { name: symbol.name, lexicalScope: symbol.lexicalScope, declarationSpan, bodySpan, sourceReceipt };
  const candidates: Candidate[] = [];
  let boundary: Boundary | null = null;

  function stop(node: AstLine | undefined, kind: string, reasonCode: string) {
    boundary ??= { kind, span: range(node), reasonCode };
  }

  function pathShape(pathKind: AstLine | undefined) {
    const path = child(pathKind, "Path {");
    const segments = child(path, "segments:")?.children.filter(segment => segment.text === "PathSegment {") ?? [];
    const single = pathKind?.children[0]?.text === "None," && segments.length === 1;
    const plain = single && child(segments[0], "args:")?.text === "args: None,";
    return { path, segment: segments[0], single, plain };
  }

  function containsMacro(node: AstLine | undefined): boolean {
    return node !== undefined && (node.text === "kind: MacCall(" || node.children.some(containsMacro));
  }

  function checkPlainType(type: AstLine | undefined) {
    if (pathShape(child(type, "kind: Path(")).plain) return;
    const macro = containsMacro(type);
    stop(type, macro ? "type_macro" : "type", macro ? "RUST_CALL_MACRO" : incompleteBody);
  }

  function addBinding(pattern: AstLine | undefined, kind: Binding["kind"], block: Span, bindings: Binding[]) {
    const ident = child(pattern, "kind: Ident(");
    const spelling = ident?.children.map(line => patternIdentifier.exec(line.text)?.[1]).find(Boolean);
    const bindingSpan = range(pattern);
    if (!spelling || !bindingSpan || ident?.children.at(-1)?.text !== "None,") {
      if (child(pattern, "kind: Wild,") && bindingSpan) return;
      stop(pattern, kind, incompleteBody);
      return;
    }
    const snippet = bytes.subarray(bindingSpan.startByte, bindingSpan.endByte).toString("utf8");
    const rawName = /(?:^|[^_\p{ID_Continue}])((?:r#)?[_\p{ID_Start}][_\p{ID_Continue}]*)$/u.exec(snippet)?.[1];
    if (!rawName || rustIdentifierName(rawName) !== rustIdentifierName(spelling)) {
      stop(pattern, kind, incompleteBody);
      return;
    }
    bindings.push({ spelling: rawName, kind, bindingSpan, lexicalBlockSpan: block, sourceReceipt });
  }

  function walkBlock(blockNode: AstLine, inherited: readonly Binding[]) {
    const block = range(blockNode);
    const statements = child(blockNode, "stmts:");
    if (!block || !statements || child(blockNode, "rules:")?.text !== "rules: Default,") {
      stop(blockNode, "block", incompleteBody);
      return;
    }
    const bindings = [...inherited];
    for (const statement of statements.children) {
      if (boundary) return;
      if (statement.text !== "Stmt {") {
        if (statement.text !== "},") stop(blockNode, "statement", incompleteBody);
        continue;
      }
      const kind = child(statement, "kind:");
      if (kind?.text === "kind: Empty,") continue;
      if (kind?.text === "kind: Let(") {
        const local = child(kind, "Local {");
        if (child(local, "attrs:")?.text !== "attrs: [],") {
          stop(statement, "local", "RUST_CALL_CONDITIONAL_SCOPE");
          return;
        }
        const pending: Binding[] = [];
        addBinding(child(local, "pat: Pat {"), "pattern", block, pending);
        if (boundary) return;
        const annotation = child(local, "ty:");
        if (annotation?.text !== "ty: None,") checkPlainType(child(annotation, "Ty {"));
        if (boundary) return;
        const init = child(local, "kind: Init(");
        if (init) walkExpression(child(init, "Expr {"), block, bindings);
        else if (child(local, "kind:")?.text !== "kind: Decl,") {
          stop(statement, "local", "RUST_CALL_CONDITIONAL_SCOPE");
        }
        if (!boundary) bindings.push(...pending);
      } else if (kind?.text === "kind: Item(") {
        const macro = child(child(kind, "Item {"), "kind: MacroDef(");
        stop(statement, macro ? "macro_definition" : "item", macro ? "RUST_CALL_MACRO" : "RUST_CALL_NESTED_BODY");
      } else if (kind?.text === "kind: MacCall(") stop(statement, "macro", "RUST_CALL_MACRO");
      else if (kind?.text === "kind: Expr(" || kind?.text === "kind: Semi(") walkExpression(child(kind, "Expr {"), block, bindings);
      else stop(statement, "statement", incompleteBody);
    }
  }

  function walkList(kind: AstLine, owner: AstLine, block: Span, bindings: readonly Binding[]) {
    if (child(kind, "[],")) return;
    const items = child(kind, "[");
    if (!items) {
      stop(owner, "expression_list", incompleteBody);
      return;
    }
    for (const operand of items.children) {
      if (boundary) break;
      if (operand.text !== "},") walkExpression(operand, block, bindings);
    }
  }

  function walkExpression(node: AstLine | undefined, block: Span, bindings: readonly Binding[]) {
    if (boundary) return;
    const kind = child(node, "kind:");
    const tag = /^kind: ([A-Za-z]+)[(,]/u.exec(kind?.text ?? "")?.[1] ?? "expression";
    if (!node || node.text !== "Expr {" || !kind) {
      stop(node, tag, incompleteBody);
      return;
    }
    const operator = tag === "Binary" ? child(child(kind, "Spanned {"), "node:")?.text : undefined;
    if (tag === "Binary" && !operator) {
      stop(node, tag, incompleteBody);
      return;
    }
    if (child(node, "attrs:")?.text !== "attrs: []," || conditionalExpressions.has(tag)
      || operator === "node: And," || operator === "node: Or,") {
      stop(node, tag, "RUST_CALL_CONDITIONAL_SCOPE");
      return;
    }
    if (tag === "Closure" || tag === "MacCall" || tag === "MethodCall") {
      stop(node, tag, tag === "Closure" ? "RUST_CALL_CLOSURE" : tag === "MacCall" ? "RUST_CALL_MACRO" : "RUST_CALL_METHOD");
      return;
    }
    if (!directExpressions.has(tag)) {
      stop(node, tag, incompleteBody);
      return;
    }
    if (tag === "Call") {
      const pathKind = child(child(kind, "Expr {"), "kind: Path(");
      const { path, segment, single, plain } = pathShape(pathKind);
      if (!single) {
        stop(node, tag, pathKind ? "RUST_CALL_QUALIFIED_PATH" : "RUST_CALL_UNSUPPORTED_CALLEE");
        return;
      }
      const ident = identifier.exec(child(segment, "ident:")?.text ?? "")?.[1];
      if (!ident || !plain) {
        stop(node, tag, "RUST_CALL_UNSUPPORTED_CALLEE");
        return;
      }
      const callSpan = range(node);
      const calleePathSpan = range(path);
      const spelling = calleePathSpan && bytes.subarray(calleePathSpan.startByte, calleePathSpan.endByte).toString("utf8");
      if (!callSpan || !calleePathSpan || !spelling || rustIdentifierName(spelling) !== rustIdentifierName(ident)
        || callSpan.startByte < block.startByte || callSpan.endByte > block.endByte
        || calleePathSpan.startByte < callSpan.startByte || calleePathSpan.endByte > callSpan.endByte) {
        stop(node, tag, incompleteBody);
        return;
      }
      walkList(kind, node, block, bindings);
      if (!boundary) candidates.push({ calleeSpelling: spelling, callSpan, calleePathSpan, lexicalBlockSpan: block, sourceReceipt,
        bindings: [...bindings].sort((left, right) => left.bindingSpan.startByte - right.bindingSpan.startByte) });
    } else if (tag === "Path") {
      const shape = pathShape(kind);
      if (!shape.plain) stop(node, tag, shape.single ? "RUST_CALL_UNSUPPORTED_CALLEE" : "RUST_CALL_QUALIFIED_PATH");
    } else if (tag === "Block") {
      const nested = child(kind, "Block {");
      if (nested) walkBlock(nested, bindings);
      else stop(node, tag, incompleteBody);
    } else if (tag === "Array" || tag === "Tup") {
      walkList(kind, node, block, bindings);
    } else if (tag === "Ret") {
      const value = child(kind, "Some(");
      if (value) walkExpression(child(value, "Expr {"), block, bindings);
      else if (!child(kind, "None,")) stop(node, tag, incompleteBody);
    } else if (tag !== "Lit") {
      const operands = kind.children.filter(operand => operand.text === "Expr {");
      const needsTwo = tag === "Assign" || tag === "AssignOp" || tag === "Binary" || tag === "Index";
      if (operands.length !== (needsTwo ? 2 : 1)) {
        stop(node, tag, incompleteBody);
        return;
      }
      for (const operand of operands) walkExpression(operand, block, bindings);
      if (tag === "Cast" && !boundary) checkPlainType(child(kind, "Ty {"));
    }
  }

  const parameters = child(child(child(functionNode, "sig: FnSig {"), "decl: FnDecl {"), "inputs:");
  const bindings: Binding[] = [];
  if (!parameters) return failure("RUST_CALLER_OBSERVATION_INCOMPLETE");
  for (const parameter of parameters.children.filter(node => node.text === "Param {")) {
    if (boundary) break;
    if (child(parameter, "attrs:")?.text !== "attrs: [],") {
      stop(parameter, "parameter", "RUST_CALL_CONDITIONAL_SCOPE");
      break;
    }
    addBinding(child(parameter, "pat: Pat {"), "parameter", bodySpan, bindings);
  }
  if (!boundary) walkBlock(body, bindings);
  candidates.sort((left, right) => left.callSpan.startByte - right.callSpan.startByte
    || left.callSpan.endByte - right.callSpan.endByte || left.calleePathSpan.startByte - right.calleePathSpan.startByte);
  const stopped: Boundary | null = boundary as Boundary | null;
  return { caller, candidates, boundary: stopped, status: stopped ? "incomplete" : "observed",
    reasonCode: stopped?.reasonCode ?? null, bodyCoverage: stopped ? "partial" : "complete",
    outcome: stopped ? null : candidates.length ? "actual_call_shapes" : "witnessed_no_supported_call_shape" };
}

export async function observeRustCalls(repo: string, file: string, callerName: string) {
  const request = { file, callerName };
  const initialTrace = { semanticBinding: false, sourceReceipt: null, freshnessReceipt: null, reads: [] } as const;
  const root = await realpath(repo).then(async path => (await stat(path)).isDirectory() ? path : null).catch(() => null);
  if (!root) return { schema, request, ...empty, status: "incomplete", reasonCode: "RUST_CALL_SOURCE_ROOT_UNAVAILABLE",
    trace: { ...initialTrace, stoppedAt: "source_binding" } };
  const rustcBin = await stableRustc().catch(() => null);
  if (!rustcBin) return { schema, request, ...empty, status: "incomplete", reasonCode: "RUST_CALL_TOOLCHAIN_UNAVAILABLE",
    trace: { ...initialTrace, stoppedAt: "toolchain" } };
  const lines: string[] = [];
  let projection: ReturnType<typeof projectCalls> | undefined;
  const observed = await observeRustSource(root, file, (source, receipt, bytes) => {
    projection = projectCalls(source, bytes, lines, callerName, receipt);
  }, { rustcBin, observeLine: line => lines.push(line) });
  const trace = { sourceReceipt: null, freshnessReceipt: null, ...observed.trace };
  if (observed.status !== "observed") return { schema, request, ...empty, status: "incomplete", reasonCode: observed.reasonCode, trace };
  if (!projection) return { schema, request, ...empty, status: "incomplete", reasonCode: "RUST_CALLER_OBSERVATION_INCOMPLETE", trace };
  return { schema, request, ...projection, trace, sourceLayout: observed.sourceLayout, macroBoundaries: observed.macroBoundaries };
}
