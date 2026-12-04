import { child, observeRustBodySyntax, rustFunctionBody, rustPathShape, sourceRanges,
  type RustAstLine, type RustByteSpan } from "./rust-body-syntax.js";
import { rustIdentifierName, rustRootInventory, type RustSyntaxObservation } from "./rust-source-observation.js";

export type ValueRequest = { file: string; name: string; line: number; column: number; direction: "origin" };
type Span = RustByteSpan;
type AstLine = RustAstLine;
type Site = { span: Span; blockSpan: Span; sourceReceipt: string };
type PatternEvent = Site & { kind: "local_pattern"; spelling: string; patternSpan: Span };
type WildcardAnchor = Site & { kind: "wildcard_pattern"; spelling: "_" };
export type PathEvent = Site & { kind: "bare_path"; spelling: string; role: "rvalue" | "assignee_syntax" | "discarded_place" };
export type ValueEvent = PatternEvent | PathEvent
  | (Site & { kind: "initializer"; patternSpan: Span; rhsSpan: Span | null })
  | (Site & { kind: "ordinary_assignment"; assigneeSpan: Span; rhsSpan: Span });
type Boundary = { kind: string; span: Span | null; reasonCode: string };

const schema = "nnanything.nn-code.rust-value-observation.v1";
const empty = { caller: null, anchor: null, events: [], boundary: null, bodyCoverage: "unassessed" } as const;
const incomplete = "RUST_VALUE_BODY_OBSERVATION_INCOMPLETE";
const arithmetic = new Set(["node: Add,", "node: Sub,", "node: Mul,", "node: Div,", "node: Rem,"]);
const control = new Set(["If", "Let", "Match", "While", "ForLoop", "Loop", "Try", "TryBlock", "Break", "Continue", "Closure"]);

function plainValueType(node: AstLine | undefined): boolean {
  const kind = child(node, "kind:");
  if (rustPathShape(kind).plain) return true;
  if (kind?.text !== "kind: Tup(") return false;
  if (child(kind, "[],")) return true;
  const members = child(kind, "[");
  return members !== undefined
    && members.children.every(member => member.text === "}," || member.text === "Ty {" && plainValueType(member));
}

function inside(offset: number, span: Span) {
  return span.startByte <= offset && offset < span.endByte;
}

export function projectValues(source: RustSyntaxObservation, bytes: Buffer, lines: readonly string[], request: ValueRequest,
  sourceReceipt: string, straightLine = false) {
  const { point, range } = sourceRanges(bytes);
  const offset = point(request.line, request.column);
  const failed = (reasonCode: string) => ({ ...empty, status: "incomplete" as const, reasonCode });
  if (offset === undefined || offset === bytes.length) return failed("RUST_VALUE_ANCHOR_POSITION_OUTSIDE_SOURCE");
  const { rootSymbols, ordinaryRootScope, closedScope } = rustRootInventory(source);
  if (!ordinaryRootScope || straightLine && !closedScope) return failed("RUST_VALUE_CALLER_UNASSESSED");
  const matching = rootSymbols.filter(symbol => {
    const start = point(symbol.declSpan.startLine, symbol.declSpan.startCol);
    const end = point(symbol.declSpan.endLine, symbol.declSpan.endCol);
    return start !== undefined && end !== undefined && start <= offset && offset < end;
  });
  if (matching.length !== 1) return failed("RUST_VALUE_CALLER_UNASSESSED");
  const [symbol] = matching;
  const syntax = rustFunctionBody(source, lines, symbol!, range);
  if (!syntax || !inside(offset, syntax.bodySpan)) return failed("RUST_VALUE_CALLER_UNASSESSED");
  const { body, functionNode, declarationSpan, bodySpan } = syntax;
  const caller = { name: symbol!.name, declarationSpan, bodySpan, sourceReceipt };
  const events: ValueEvent[] = [];
  const wildcardAnchors: WildcardAnchor[] = [];
  let boundary: Boundary | null = null;

  function stop(node: AstLine | undefined, kind: string, reasonCode = incomplete) {
    boundary ??= { kind, span: range(node), reasonCode };
  }

  function site(node: AstLine | undefined, blockSpan: Span): Site | null {
    const span = range(node);
    return span && span.startByte >= blockSpan.startByte && span.endByte <= blockSpan.endByte
      ? { span, blockSpan, sourceReceipt } : null;
  }

  function path(node: AstLine | undefined, block: Span, role: PathEvent["role"]): PathEvent | null {
    const kind = child(node, "kind: Path(");
    const shape = rustPathShape(kind);
    const actual = site(shape.path, block);
    const spelling = actual && bytes.subarray(actual.span.startByte, actual.span.endByte).toString("utf8");
    const ident = /^ident: (.+?)#0,$/u.exec(child(shape.segment, "ident:")?.text ?? "")?.[1];
    if (child(node, "attrs:")?.text !== "attrs: []," || !shape.plain || !actual || !spelling || !ident
      || rustIdentifierName(spelling) !== rustIdentifierName(ident)) {
      stop(node, role, "RUST_VALUE_UNSUPPORTED_PATH");
      return null;
    }
    const result: PathEvent = { ...actual, kind: "bare_path", spelling, role };
    events.push(result);
    return result;
  }

  function pattern(node: AstLine | undefined, block: Span) {
    const actual = site(node, block);
    if (actual && child(node, "kind: Wild,")) {
      wildcardAnchors.push({ ...actual, kind: "wildcard_pattern", spelling: "_" });
      return actual.span;
    }
    const ident = child(node, "kind: Ident(");
    const name = ident?.children.map(line => /^(.+?)#0,$/u.exec(line.text)?.[1]).find(Boolean);
    const patternSpan = actual?.span;
    const rawPattern = patternSpan && bytes.subarray(patternSpan.startByte, patternSpan.endByte).toString("utf8");
    const spelling = rawPattern && /(?:^|[^_\p{XID_Continue}])((?:r#)?[_\p{XID_Start}][_\p{XID_Continue}]*)$/u.exec(rawPattern)?.[1];
    if (!actual || !name || !spelling || ident?.children.at(-1)?.text !== "None,"
      || rustIdentifierName(spelling) !== rustIdentifierName(name)
      || straightLine && !/^(?:mut\s+)?$/u.test(rawPattern!.slice(0, -spelling.length))) {
      stop(node, "pattern", "RUST_VALUE_UNSUPPORTED_PATTERN");
      return null;
    }
    const span = { ...actual.span, startLine: actual.span.endLine,
      startCol: actual.span.endCol - [...spelling].length, startByte: actual.span.endByte - Buffer.byteLength(spelling) };
    events.push({ ...actual, span, kind: "local_pattern", spelling, patternSpan: actual.span });
    return actual.span;
  }

  function walkLocal(statement: AstLine, node: AstLine | undefined, block: Span) {
    if (child(node, "attrs:")?.text !== "attrs: [],") {
      stop(statement, "local", "RUST_VALUE_UNSUPPORTED_ATTRIBUTES");
      return;
    }
    const patternNode = child(node, "pat: Pat {");
    const patternSpan = pattern(patternNode, block);
    if (!patternSpan) {
      stop(patternNode, "pattern", "RUST_VALUE_UNSUPPORTED_PATTERN");
      return;
    }
    const annotation = child(node, "ty:");
    if (annotation?.text !== "ty: None," && !plainValueType(child(annotation, "Ty {"))) {
      stop(child(annotation, "Ty {"), "type", "RUST_VALUE_UNSUPPORTED_TYPE");
      return;
    }
    const init = child(node, "kind: Init(");
    const rhs = child(init, "Expr {");
    if (init) walkExpression(rhs, block, child(patternNode, "kind: Wild,") !== undefined);
    else if (child(node, "kind:")?.text !== "kind: Decl,") stop(statement, "local", "RUST_VALUE_UNSUPPORTED_LOCAL");
    if (boundary) return;
    const actual = site(statement, block);
    const rhsSpan = range(rhs);
    if (!actual || (init && !rhsSpan)) {
      stop(statement, "local");
      return;
    }
    events.push({ ...actual, kind: "initializer", patternSpan, rhsSpan });
  }

  function walkBlock(node: AstLine | undefined) {
    const block = range(node);
    const statements = child(node, "stmts:");
    if (!block || !statements || child(node, "rules:")?.text !== "rules: Default,") {
      stop(node, "block");
      return;
    }
    for (const statement of statements.children) {
      if (boundary) break;
      if (statement.text === "},") continue;
      const kind = child(statement, "kind:");
      if (kind?.text === "kind: Empty,") continue;
      if (kind?.text === "kind: Let(") walkLocal(statement, child(kind, "Local {"), block);
      else if (kind?.text === "kind: Expr(" || kind?.text === "kind: Semi(") walkExpression(child(kind, "Expr {"), block);
      else if (kind?.text === "kind: MacCall(") stop(statement, "macro", "RUST_VALUE_UNSUPPORTED_MACRO");
      else if (kind?.text === "kind: Item(") stop(statement, "item", "RUST_VALUE_UNSUPPORTED_NESTED_ITEM");
      else stop(statement, "statement");
    }
  }

  function walkExpression(node: AstLine | undefined, block: Span, discardPlace = false) {
    if (boundary) return;
    const kind = child(node, "kind:");
    const tag = /^kind: ([A-Za-z]+)[(,]/u.exec(kind?.text ?? "")?.[1];
    if (!node || node.text !== "Expr {" || !kind || !tag) {
      stop(node, "expression");
      return;
    }
    if (straightLine && (tag === "Ret" || tag === "Binary" || tag === "Unary")) {
      stop(node, tag, tag === "Ret" ? "RUST_VALUE_UNREACHABLE_PATH" : "RUST_VALUE_UNSUPPORTED_EFFECT");
      return;
    }
    if (child(node, "attrs:")?.text !== "attrs: [],") {
      stop(node, tag, "RUST_VALUE_UNSUPPORTED_ATTRIBUTES");
      return;
    }
    const operands = kind.children.filter(part => part.text === "Expr {");
    const operator = child(child(kind, "Spanned {"), "node:")?.text ?? "";
    if (tag === "Path") path(node, block, discardPlace ? "discarded_place" : "rvalue");
    else if (tag === "Block") walkBlock(child(kind, "Block {"));
    else if (tag === "Lit") {
      const variant = child(child(kind, "Lit {"), "kind:")?.text;
      if (variant !== "kind: Integer," && variant !== "kind: Bool,") stop(node, "literal", "RUST_VALUE_UNSUPPORTED_LITERAL");
    } else if (tag === "Assign" && operands.length === 2) {
      const assignee = path(operands[0], block, "assignee_syntax");
      if (!assignee) return;
      walkExpression(operands[1], block);
      if (boundary) return;
      const actual = site(node, block);
      const rhsSpan = range(operands[1]);
      if (actual && rhsSpan) events.push({ ...actual, kind: "ordinary_assignment", assigneeSpan: assignee.span, rhsSpan });
      else stop(node, "assignment");
    } else if (tag === "Paren" && operands.length === 1) {
      walkExpression(operands[0], block, discardPlace);
    } else if (tag === "Unary" && operands.length === 1 && child(kind, "Neg,")
      || tag === "Binary" && operands.length === 2 && arithmetic.has(operator)) {
      for (const operand of operands) walkExpression(operand, block);
    } else if (tag === "Tup") {
      if (child(kind, "[],")) return;
      const items = child(kind, "[");
      if (!items) stop(node, "tuple");
      else for (const operand of items.children) {
        if (operand.text !== "},") walkExpression(operand, block);
      }
    } else if (tag === "Ret") {
      const value = child(kind, "Some(");
      if (value) walkExpression(child(value, "Expr {"), block);
      else if (!child(kind, "None,")) stop(node, "return");
    } else if (control.has(tag) || operator === "node: And," || operator === "node: Or,") {
      stop(node, tag, "RUST_VALUE_UNSUPPORTED_CONTROL");
    } else if (tag === "Call" || tag === "MethodCall") stop(node, tag, "RUST_VALUE_UNSUPPORTED_CALL");
    else if (tag === "AddrOf") stop(node, tag, "RUST_VALUE_UNSUPPORTED_BORROW");
    else if (tag === "MacCall") stop(node, tag, "RUST_VALUE_UNSUPPORTED_MACRO");
    else stop(node, tag, "RUST_VALUE_UNSUPPORTED_EXPRESSION");
  }

  const signature = child(child(functionNode, "sig: FnSig {"), "decl: FnDecl {");
  const inputs = child(signature, "inputs:");
  if (!inputs) return failed("RUST_VALUE_CALLER_UNASSESSED");
  if (straightLine && inputs.text !== "inputs: [],") return failed("RUST_VALUE_UNSUPPORTED_PARAMETERS");
  for (const parameter of inputs.children) {
    if (parameter.text === "},") continue;
    if (parameter.text !== "Param {" || child(parameter, "attrs:")?.text !== "attrs: [],") {
      stop(parameter, "parameter", "RUST_VALUE_UNSUPPORTED_ATTRIBUTES");
      break;
    }
    const pat = child(parameter, "pat: Pat {");
    if (!child(pat, "kind: Wild,") && child(pat, "kind: Ident(")?.children.at(-1)?.text !== "None,") {
      stop(pat, "parameter_pattern", "RUST_VALUE_UNSUPPORTED_PATTERN");
      break;
    }
    const ty = child(parameter, "ty: Ty {");
    if (!plainValueType(ty)) {
      stop(ty, "parameter_type", "RUST_VALUE_UNSUPPORTED_TYPE");
      break;
    }
  }
  const output = child(signature, "output:");
  const resultType = child(output, "Ty {");
  if (!boundary && output?.text !== "output: Default(" && !plainValueType(resultType)) {
    stop(resultType, "return_type", "RUST_VALUE_UNSUPPORTED_TYPE");
  }
  if (!boundary) walkBlock(body);
  if (straightLine && !boundary) {
    const assignments = events.filter(event => event.kind === "ordinary_assignment");
    const nested = assignments.find(outer => assignments.some(inner => outer !== inner
      && outer.rhsSpan.startByte <= inner.span.startByte && inner.span.endByte <= outer.rhsSpan.endByte));
    if (nested) boundary = { kind: "assignment_rhs", span: nested.rhsSpan, reasonCode: "RUST_VALUE_UNSUPPORTED_EFFECT" };
  }
  const stopped = boundary as Boundary | null;
  const cutoff = stopped?.span?.startByte;
  const prefix = cutoff === undefined ? events : events.filter(event => event.span.endByte <= cutoff);
  prefix.sort((left, right) => left.span.startByte - right.span.startByte
    || left.span.endByte - right.span.endByte || left.kind.localeCompare(right.kind));
  const anchor = (prefix.find(event => (event.kind === "local_pattern" || event.kind === "bare_path")
    && event.span.startByte === offset) as PathEvent | PatternEvent | undefined)
    ?? wildcardAnchors.find(event => event.span.startByte === offset && (cutoff === undefined || event.span.endByte <= cutoff));
  let reason = stopped?.reasonCode ?? null;
  if (!anchor) reason = stopped ? "RUST_VALUE_ANCHOR_UNASSESSED" : "RUST_VALUE_ANCHOR_ABSENT";
  else if (anchor.kind === "local_pattern" || anchor.kind === "wildcard_pattern") reason = "RUST_VALUE_ANCHOR_PATTERN";
  else if (anchor.role === "assignee_syntax") reason = "RUST_VALUE_ANCHOR_ASSIGNEE";
  else if (anchor.role === "discarded_place") reason = "RUST_VALUE_ANCHOR_DISCARDED_PLACE";
  else if (rustIdentifierName(anchor.spelling) !== rustIdentifierName(request.name)) reason = "RUST_VALUE_ANCHOR_NAME_MISMATCH";
  return { caller, anchor: anchor ?? null, events: prefix, boundary: stopped, bodyCoverage: stopped ? "partial" : "complete",
    status: reason ? "incomplete" : "observed", reasonCode: reason };
}

export async function observeRustValues(repo: string, request: ValueRequest) {
  let projection: ReturnType<typeof projectValues> | undefined;
  const observed = await observeRustBodySyntax(repo, request.file, (source, receipt, bytes, lines) => {
    projection = projectValues(source, bytes, lines, request, receipt);
  });
  const trace = { edition: "2021", sourceReceipt: null, freshnessReceipt: null, ...observed.trace };
  if (observed.status !== "observed") return { schema, request, ...empty, status: "incomplete", reasonCode: observed.reasonCode, trace };
  return { schema, request, ...projection ?? { ...empty, status: "incomplete", reasonCode: incomplete }, trace };
}
