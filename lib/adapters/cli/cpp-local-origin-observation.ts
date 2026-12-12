import {
  cppAnchorByte, cppSourceSpan, type CppAstNode, type CppSourceSpan, type readCppSource,
} from "./cpp-retained-observation.js";

type Source = Parameters<Parameters<typeof readCppSource>[3]>[0];
type Position = { line: number; column: number };
type Write = { ref: string; token: CppSourceSpan; expression: CppSourceSpan; blockPath: number[];
  role: "initialization" | "assignment"; sameNameDeclarationOutsideReadBlocks: boolean };
type Read = { token: CppSourceSpan; blockPath: number[]; name: string };
type BoundWrite = { write: Write; identity: string | undefined; value: CppAstNode };
type ScopedStatement = { node: CppAstNode; blocks: number[] };

const flowUnknown = "CPP_VALUE_FLOW_UNVERIFIED";
const evaluationUnknown = "CPP_VALUE_EVALUATION_UNVERIFIED";

function contains(span: CppSourceSpan | null, byte: number) {
  return span !== null && span.startByte <= byte && byte < span.endByte;
}

function blockContains(parent: readonly number[], child: readonly number[]) {
  return parent.every((block, index) => block === child[index]);
}

function hasJump(node: CppAstNode): boolean {
  return node.kind === "GotoStmt" || node.kind === "IndirectGotoStmt" || node.kind === "LabelStmt"
    || (node.inner ?? []).some(hasJump);
}

export function locateCppLocalValueBody({ ast, bytes, inventory }: Source, position: Position) {
  const offset = cppAnchorByte(bytes, position);
  const span = (node: CppAstNode) => cppSourceSpan(bytes, node.range?.begin, node.range?.end);
  if (offset === null) return { reason: "CPP_VALUE_ANCHOR_UNOBSERVED" };
  const owner = inventory.candidates.find(item => item.hasBody === true && item.owner.length === 0 && contains(item.declarationSpan, offset));
  const declaration = owner && ast.inner?.find(node => node.kind === "FunctionDecl" && node.loc?.offset === owner.nameSpan.startByte);
  const parts = declaration?.inner;
  const body = parts?.length === 1 && parts[0]?.kind === "CompoundStmt" ? parts[0] : undefined;
  if (declaration?.type?.qualType !== "int ()" || !body || !contains(span(body), offset)) return { reason: "CPP_VALUE_FUNCTION_OUTSIDE_SLICE" };
  const structuralBoundary = inventory.boundaries.find(reason => reason === "CPP_LOCATION_OUTSIDE_TRANSLATION_UNIT");
  if (structuralBoundary) return { reason: structuralBoundary };
  return { body, offset, span };
}

export function cppLocalValueStatements(body: CppAstNode, span: (node: CppAstNode) => CppSourceSpan | null): ScopedStatement[] {
  const statements: ScopedStatement[] = [];
  function visit(block: CppAstNode, parents: readonly number[]) {
    const location = span(block);
    if (!location) return;
    const blocks = [...parents, location.startByte];
    for (const child of block.inner ?? []) {
      if (child.kind === "CompoundStmt") visit(child, blocks);
      else statements.push({ node: child, blocks });
    }
  }
  visit(body, []);
  return statements;
}

export function cppIsValueRead(ancestors: readonly CppAstNode[]) {
  let index = ancestors.length - 1;
  while (ancestors[index]?.kind === "ParenExpr") index -= 1;
  const cast = ancestors[index];
  return cast?.kind === "ImplicitCastExpr" && cast.castKind === "LValueToRValue";
}

export function observeCppLocalOrigin(source: Source, position: Position) {
  const { bytes } = source;
  const unavailable = (reason: string) => ({ read: null, candidates: [] as Write[], reason, verify: null });
  const located = locateCppLocalValueBody(source, position);
  if (!located.body) return unavailable(located.reason);
  const { body, offset, span } = located;

  const matches: { node: CppAstNode; ancestors: CppAstNode[]; token: CppSourceSpan }[] = [];
  function findAnchor(node: CppAstNode, ancestors: CppAstNode[]) {
    const token = span(node);
    if (!contains(token, offset)) return;
    if (token && node.kind === "DeclRefExpr") matches.push({ node, ancestors, token });
    for (const child of node.inner ?? []) findAnchor(child, [...ancestors, node]);
  }
  findAnchor(body, []);
  if (matches.length !== 1) return unavailable("CPP_VALUE_ANCHOR_UNOBSERVED");
  const { node: anchor, ancestors, token } = matches[0]!;
  if (ancestors.some(node => node.kind === "UnaryExprOrTypeTraitExpr" || node.kind === "CXXNoexceptExpr")) {
    return unavailable("CPP_VALUE_READ_UNEVALUATED");
  }
  if (!cppIsValueRead(ancestors)) {
    return unavailable("CPP_VALUE_ANCHOR_NOT_READ");
  }

  const statements = cppLocalValueStatements(body, span);
  const anchored = statements.find(statement => contains(span(statement.node), offset));
  if (!anchored) return unavailable(flowUnknown);
  const read: Read = { token, blockPath: anchored.blocks, name: bytes.toString("utf8", token.startByte, token.endByte) };
  const writes = new Map<CppAstNode, BoundWrite>();
  const sameNameDeclarations: { byte: number; blocks: number[] }[] = [];

  for (const { node, blocks } of statements) {
    if (node.kind !== "DeclStmt") continue;
    for (const child of node.inner ?? []) {
      const location = cppSourceSpan(bytes, child.loc, child.loc);
      if (child.kind === "VarDecl" && child.name === read.name && location) {
        sameNameDeclarations.push({ byte: location.startByte, blocks });
      }
    }
  }

  for (const { node, blocks } of statements) {
    const children = node.inner ?? [];
    const declared = node.kind === "DeclStmt" && children.length === 1 && children[0]?.kind === "VarDecl" ? children[0] : null;
    const assigned = node.kind === "BinaryOperator" && node.opcode === "=" && children.length === 2
      && children[0]?.kind === "DeclRefExpr" ? children[0] : null;
    const target = declared ?? assigned;
    const value = declared ? declared.inner?.length === 1 ? declared.inner[0] : undefined : assigned ? children[1] : undefined;
    if (!target || !value) continue;
    const token = declared ? cppSourceSpan(bytes, declared.loc, declared.loc) : span(target);
    const expression = span(declared ?? node);
    if (!token || !expression) continue;
    const sameNameDeclarationOutsideReadBlocks = sameNameDeclarations.some(item =>
      item.byte < token.startByte && blockContains(item.blocks, blocks) && !blockContains(item.blocks, read.blockPath));
    writes.set(node, { write: { ref: `write@${token.startByte}`, token, expression, blockPath: blocks,
      role: declared ? "initialization" : "assignment", sameNameDeclarationOutsideReadBlocks },
    identity: declared?.id ?? assigned?.referencedDecl?.id, value });
  }
  const matching = [...writes.values()].filter(({ write }) =>
    bytes.toString("utf8", write.token.startByte, write.token.endByte) === read.name);
  if (matching.length > 128) return { read, candidates: [], reason: "CPP_VALUE_CANDIDATE_BUDGET", verify: null };
  const candidates = matching.map(({ write }) => write);

  function verify(proposal: Write) {
    const selected = matching.find(item => item.write === proposal);
    const readIdentity = anchor.referencedDecl?.id;
    if (!selected?.identity || !readIdentity || selected.identity !== readIdentity) return "CPP_VALUE_IDENTITY_UNVERIFIED";
    if (proposal.expression.endByte > read.token.startByte) return "CPP_VALUE_WRITE_AFTER_READ";
    const values = new Map<string, bigint | null>();
    const lastWrite = new Map<string, Write>();
    const integer = (value: bigint) => value >= -32767n && value <= 32767n ? value : null;

    function evaluate(node: CppAstNode): bigint | null | undefined {
      if (node.type?.qualType !== "int") return undefined;
      const inputs = node.inner ?? [];
      if (node.kind === "IntegerLiteral" && node.value !== undefined && /^\d+$/u.test(node.value)) return integer(BigInt(node.value));
      if (node.kind === "ImplicitCastExpr" && node.castKind === "LValueToRValue" && inputs.length === 1) {
        let leaf = inputs[0]!;
        while (leaf.kind === "ParenExpr" && leaf.inner?.length === 1) leaf = leaf.inner[0]!;
        if (leaf.kind !== "DeclRefExpr" || leaf.referencedDecl?.kind !== "VarDecl") return undefined;
        return values.get(leaf.referencedDecl.id ?? "") ?? null;
      }
      if (node.kind === "ParenExpr" && inputs.length === 1) return evaluate(inputs[0]!);
      if (node.kind === "UnaryOperator" && inputs.length === 1 && (node.opcode === "+" || node.opcode === "-")) {
        const child = evaluate(inputs[0]!);
        return typeof child === "bigint" ? integer(node.opcode === "-" ? -child : child) : child;
      }
      if (node.kind !== "BinaryOperator" || inputs.length !== 2 || !["+", "-", "*"].includes(node.opcode ?? "")) return undefined;
      const left = evaluate(inputs[0]!);
      const right = evaluate(inputs[1]!);
      if (left === undefined || right === undefined) return undefined;
      if (left === null || right === null) return null;
      return integer(node.opcode === "+" ? left + right : node.opcode === "-" ? left - right : left * right);
    }

    for (const statement of statements) {
      const current = statement.node;
      const variable = current.kind === "DeclStmt" && current.inner?.length === 1 ? current.inner[0] : undefined;
      if (variable && (variable.kind !== "VarDecl" || variable.type?.qualType !== "int" || variable.storageClass || !variable.id)) return flowUnknown;
      const write = writes.get(current);
      const expression = write?.value ?? (current.kind === "ReturnStmt" && current.inner?.length === 1 ? current.inner[0] : null);
      if (write?.write.role === "assignment" && (!write.identity || !values.has(write.identity))) return flowUnknown;
      if (!expression && !(variable && !variable.inner?.length)) return flowUnknown;
      const value = expression ? evaluate(expression) : null;
      if (value === undefined) return flowUnknown;
      if (expression && value === null) return evaluationUnknown;
      if (current.kind === "ReturnStmt" && statement !== anchored) return "CPP_VALUE_READ_UNREACHABLE";
      if (statement === anchored) {
        const last = lastWrite.get(readIdentity);
        return last === proposal ? null : last ? "CPP_VALUE_WRITE_COVERED" : "CPP_VALUE_WRITE_UNVERIFIED";
      }
      if (write?.identity) {
        values.set(write.identity, value);
        lastWrite.set(write.identity, write.write);
      } else if (variable?.id) values.set(variable.id, null);
    }
    return flowUnknown;
  }

  return { read, candidates, reason: hasJump(body) ? flowUnknown
    : candidates.length === 0 ? "CPP_VALUE_SOURCE_UNOBSERVED" : null, verify };
}
