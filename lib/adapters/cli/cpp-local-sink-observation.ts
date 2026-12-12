import { cppIsValueRead, cppLocalValueStatements, locateCppLocalValueBody, observeCppLocalOrigin } from "./cpp-local-origin-observation.js";
import { cppSourceSpan, isCppSourceIdentifier, type CppAstNode, type CppSourceSpan, type readCppSource } from "./cpp-retained-observation.js";

type Source = Parameters<Parameters<typeof readCppSource>[3]>[0];
type Position = { line: number; column: number };
type Read = { ref: string; token: CppSourceSpan; blocks: number[]; assignmentRhs: boolean;
  sameNameDeclarationOutsideWriteBlocks: boolean };
type Write = { ref: string; token: CppSourceSpan; expression: CppSourceSpan; blocks: number[]; name: string };
type ReadSite = { observation: Read; statement: number };

function contains(parent: readonly number[], child: readonly number[]) {
  return parent.every((block, index) => block === child[index]);
}

export function observeCppLocalSink(source: Source, position: Position) {
  const missing = (reason: string) => ({ write: null, candidates: [] as Read[], reason, verify: null, spellingGaps: [] });
  const located = locateCppLocalValueBody(source, position);
  if (!located.body) return missing(located.reason);
  const { body, offset, span } = located;
  const { bytes } = source;
  const statements = cppLocalValueStatements(body, span);
  const beforeName = (token: CppSourceSpan) => bytes.toString("utf8", token.startByte, token.endByte);
  const storage = statements.flatMap(({ node, blocks }) => {
    if (node.kind === "DeclStmt" && node.inner?.length === 1 && node.inner[0]?.kind === "VarDecl") {
      const declaration = node.inner[0];
      const token = cppSourceSpan(bytes, declaration.loc, declaration.loc);
      const expression = span(declaration);
      if (token && expression) return [{ token, expression, blocks, hasWrite: declaration.inner?.length === 1 }];
    }
    const target = node.inner?.[0];
    if (node.kind === "BinaryOperator" && node.opcode === "=" && target?.kind === "DeclRefExpr") {
      const token = span(target);
      const expression = span(node);
      if (token && expression) return [{ token, expression, blocks, hasWrite: true }];
    }
    return [];
  });
  const anchored = storage.find(item => item.hasWrite && item.token.startByte <= offset && offset < item.token.endByte);
  if (!anchored) return missing("CPP_VALUE_ANCHOR_NOT_WRITE");
  if (!isCppSourceIdentifier(beforeName(anchored.token))) return missing("CPP_VALUE_WRITE_SPELLING_UNVERIFIED");
  const write: Write = { ref: `write@${anchored.token.startByte}`, token: anchored.token, expression: anchored.expression,
    blocks: anchored.blocks, name: beforeName(anchored.token) };
  const localDeclarations = statements.flatMap(({ node, blocks }) => (node.kind !== "DeclStmt" ? [] : node.inner ?? [])
    .filter(child => child.kind === "VarDecl" && child.name === write.name && child.loc?.offset !== undefined)
    .map(child => ({ startByte: child.loc!.offset!, blocks })));
  const reads: ReadSite[] = [];
  const spellingGaps: { statement: number; token: CppSourceSpan | null }[] = [];
  for (const [statement, { node, blocks }] of statements.entries()) {
    function visit(current: CppAstNode, ancestors: CppAstNode[]) {
      if (current.kind === "UnaryExprOrTypeTraitExpr" || current.kind === "CXXNoexceptExpr") return;
      if (current.kind === "DeclRefExpr" && cppIsValueRead(ancestors)) {
        const token = span(current);
        if (!token || !isCppSourceIdentifier(beforeName(token))) {
          spellingGaps.push({ statement, token });
        } else if (beforeName(token) === write.name) {
          const sameNameDeclarationOutsideWriteBlocks = localDeclarations.some(declaration =>
            declaration.startByte < token.startByte && contains(declaration.blocks, blocks) && !contains(declaration.blocks, write.blocks));
          reads.push({ statement, observation: { ref: `read@${token.startByte}`, token, blocks,
            assignmentRhs: node.kind === "BinaryOperator" && node.opcode === "=", sameNameDeclarationOutsideWriteBlocks } });
        }
      }
      for (const child of current.inner ?? []) visit(child, [...ancestors, current]);
    }
    visit(node, []);
  }
  if (reads.length > 128) return { write, candidates: [] as Read[], reason: "CPP_VALUE_CANDIDATE_BUDGET", verify: null, spellingGaps };
  const candidates = reads.map(item => item.observation);

  function consumes(selected: Read) {
    if (selected.token.startByte < write.expression.endByte) return "CPP_VALUE_READ_BEFORE_WRITE";
    const proof = observeCppLocalOrigin(source, { line: selected.token.startLine, column: selected.token.startColumn });
    const candidate = proof.candidates.find(item => item.ref === write.ref);
    return proof.reason ?? (candidate && proof.verify ? proof.verify(candidate) : "CPP_VALUE_SOURCE_UNOBSERVED");
  }

  function verify(selected: Read) {
    const reason = consumes(selected);
    if (reason !== null) return reason;
    const anchor = reads.find(item => item.observation === selected)!;
    if (spellingGaps.some(gap => gap.statement <= anchor.statement)) {
      return "CPP_VALUE_READ_SPELLING_UNVERIFIED";
    }
    for (const item of reads) {
      if (item === anchor || item.statement > anchor.statement || consumes(item.observation) !== null) continue;
      if (item.statement === anchor.statement) return "CPP_VALUE_READ_ORDER_UNVERIFIED";
      return "CPP_VALUE_EARLIER_CONSUMER";
    }
    return null;
  }
  return { write, candidates,
    reason: candidates.length ? null : spellingGaps.length ? "CPP_VALUE_READ_SPELLING_UNVERIFIED" : "CPP_VALUE_CONSUMER_UNOBSERVED",
    verify, spellingGaps };
}
