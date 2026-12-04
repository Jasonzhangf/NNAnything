import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import ts from "typescript";
import { editorOffset, isTsJsPositionWrite, observeTsJsSymbolEvidenceFile } from "./tsjs-symbol-table-adapter.js";
import { namedDeclarationSyntaxDiagnostics } from "./tsjs-named-declaration-verifier.js";

type Span = { offset: number; endOffset: number };
type Token = Span & { raw: string; decoded: string };
type Binding = { declaration: Token; allocation: Span };
type Site = { kind: "literal" | "assignment" | "unsupported_write"; receiver: string | null;
  field: Token | null; computedKey?: Span; write: Span; beforeRead: boolean; binding: Binding | null };
type ReadReceipt = { ref: string; file: string; bytes: number };
export type PropertyEvidenceWindow = {
  receipt: ReadReceipt;
  read: { whole: Span; receiver: Token; field: Token; position: { line: number; column: number } };
  receiver: Binding;
  region: Span;
  sites: readonly Site[];
};

function isPropertyWrite(node: ts.Expression) {
  if (isTsJsPositionWrite(node, child => child.parent)) return true;
  let operand = node;
  while (ts.isParenthesizedExpression(operand.parent) || ts.isNonNullExpression(operand.parent)
    || ts.isAsExpression(operand.parent) || ts.isTypeAssertionExpression(operand.parent) || ts.isSatisfiesExpression(operand.parent)) {
    operand = operand.parent;
  }
  return ts.isDeleteExpression(operand.parent);
}

export async function observeTsJsPropertyRead(input: {
  repo: string; file: string; symbol: string; position: { line: number; column: number };
}, onWindow?: (window: PropertyEvidenceWindow) => void) {
  const { repo, file, symbol, position } = input;
  const sourceLimit = 1024 * 1024;
  const trace = { backend: "tsjs.property_observation", readReceipt: null as ReadReceipt | null,
    freshness: null as "current" | "changed" | "unavailable" | null };
  const base = { schema: "nnanything.nn-code.property-observation.v1", trace };
  const failed = (reason: unknown) => ({ ...base, status: "incomplete" as const, reason });
  let text: string | undefined;
  const loaded = await observeTsJsSymbolEvidenceFile({ repo, scope: [file], file, maxBytes: sourceLimit,
    receiveSource(source) { text = source; } });
  if (loaded.status !== "observed") return failed(loaded.reason);
  if (text === undefined || loaded.sourceBytes === undefined) return failed("property_source_unavailable");
  const receipt = { ref: randomUUID(), file, bytes: loaded.sourceBytes };
  trace.readReceipt = receipt;
  const diagnostics = namedDeclarationSyntaxDiagnostics(resolve(repo, file), text);
  if (loaded.parseErrors.length > 0 || diagnostics.length > 0) return failed("property_source_syntax_unconfirmed");
  // Parser diagnostics alone miss some early errors in blocks after the read.
  // Validate the whole retained source without executing the target program.
  const runtimeSource = file.endsWith(".ts") ? ts.transpileModule(text, { compilerOptions: {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve, verbatimModuleSyntax: true,
  } }).outputText : text;
  const syntax = spawnSync(process.execPath, ["--check", "--input-type=module"], {
    input: runtimeSource, timeout: 5000, env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (syntax.error || syntax.signal !== null) return failed("property_source_syntax_check_unavailable");
  if (syntax.status !== 0) return failed("property_source_syntax_unconfirmed");
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const offset = editorOffset(text, position);
  if (offset === null) return failed("property_anchor_outside_source");

  const span = (node: ts.Node) => ({ offset: node.getStart(ast), endOffset: node.getEnd() });
  const token = (node: ts.Identifier | ts.StringLiteral) => ({ ...span(node), raw: node.getText(ast), decoded: node.text });
  function find(node: ts.Node, at: number): ts.PropertyAccessExpression | undefined {
    if (node.getStart(ast) > at || node.getEnd() <= at) return undefined;
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) && node.name.getStart(ast) === offset) return node;
    return ts.forEachChild(node, child => find(child, at));
  }
  const anchor = find(ast, offset);
  if (anchor === undefined) return failed("property_anchor_requires_dot_member");
  if (anchor.name.text !== symbol) return failed("property_anchor_name_mismatch");
  if (isPropertyWrite(anchor)) return failed("property_anchor_is_write");
  if (!ts.isIdentifier(anchor.expression) || !ts.isIdentifier(anchor.name)) return failed("property_receiver_out_of_slice");

  const read = { whole: span(anchor), receiver: token(anchor.expression), field: token(anchor.name), position };
  let enclosing: ts.Node = anchor.parent;
  while (!ts.isSourceFile(enclosing) && !ts.isFunctionLike(enclosing)) enclosing = enclosing.parent;
  const body = "body" in enclosing && enclosing.body !== undefined && ts.isBlock(enclosing.body) ? enclosing.body : null;
  if (body === null) return { ...failed("property_execution_region_unconfirmed"), read };
  const region = span(body);
  const sites: Site[] = [];
  const allocations = new Map<string, { binding: Binding; keys: Set<string> }>();
  let receiver: Binding | null = null;
  const gaps: { reason: string; span: ReturnType<typeof span> }[] = [];
  const names = new Set<string>();
  if (ts.isFunctionLike(enclosing)) {
    for (const parameter of enclosing.parameters) {
      if (ts.isIdentifier(parameter.name) && !names.has(parameter.name.text)) names.add(parameter.name.text);
      else gaps.push({ reason: "parameter_scope_out_of_slice", span: span(parameter) });
    }
  }
  const scalar = (node: ts.Node) => ts.isNumericLiteral(node) || ts.isStringLiteral(node)
    || node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword;
  function recordUnmodeledWrites(node: ts.Node, beforeRead: boolean, flatBinding = true) {
    if (ts.isFunctionLike(node)) return;
    const useFlatBinding = flatBinding && !ts.isBlock(node) && !ts.isForStatement(node) && !ts.isForInStatement(node)
      && !ts.isForOfStatement(node) && !ts.isWithStatement(node) && !ts.isCaseBlock(node) && !ts.isClassLike(node);
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isPropertyWrite(node)) {
      const receiver = ts.isIdentifier(node.expression) ? node.expression.text : null;
      const computedKey = ts.isElementAccessExpression(node) ? span(node.argumentExpression) : undefined;
      const field = ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) ? token(node.name)
        : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? token(node.argumentExpression) : null;
      const binding = receiver === null || !useFlatBinding ? null : allocations.get(receiver)?.binding ?? null;
      sites.push({ kind: "unsupported_write", receiver, field, ...(computedKey === undefined ? {} : { computedKey }),
        write: span(node), beforeRead, binding });
    }
    if (useFlatBinding && ts.isIdentifier(node) && isTsJsPositionWrite(node, child => child.parent)) {
      allocations.delete(node.text);
    }
    ts.forEachChild(node, child => recordUnmodeledWrites(child, beforeRead, useFlatBinding));
  }
  for (const statement of body.statements) {
    const beforeRead = statement.end <= anchor.getStart(ast);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (beforeRead && ts.isIdentifier(declaration.name)) {
          if (names.has(declaration.name.text)) gaps.push({ reason: "property_binding_ambiguous", span: span(declaration.name) });
          names.add(declaration.name.text);
        }
        if (init !== undefined && ts.isIdentifier(declaration.name) && ts.isObjectLiteralExpression(init)
          && (statement.declarationList.flags & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const) {
          const name = declaration.name.text;
          const binding = { declaration: token(declaration.name), allocation: span(init) };
          const keys = new Set<string>();
          allocations.set(name, { binding, keys });
          for (const property of init.properties) {
            if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
              && property.name.text !== "__proto__" && !keys.has(property.name.text) && scalar(property.initializer)) {
              keys.add(property.name.text);
              sites.push({ kind: "literal", receiver: name, field: token(property.name), write: span(property), beforeRead, binding });
            } else {
              if (beforeRead) gaps.push({ reason: "object_shape_out_of_slice", span: span(property) });
              recordUnmodeledWrites(property, beforeRead);
            }
          }
        } else {
          if (ts.isIdentifier(declaration.name)) allocations.delete(declaration.name.text);
          if (beforeRead && (init === undefined || !ts.isIdentifier(declaration.name) || !scalar(init))) {
            gaps.push({ reason: "declaration_out_of_slice", span: span(declaration) });
          }
          recordUnmodeledWrites(declaration, beforeRead);
        }
      }
    } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)
      && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(statement.expression.left) && ts.isIdentifier(statement.expression.left.expression)
      && ts.isIdentifier(statement.expression.left.name) && scalar(statement.expression.right)) {
      const write = statement.expression.left;
      const receiver = write.expression as ts.Identifier;
      const field = write.name as ts.Identifier;
      const allocation = allocations.get(receiver.text);
      sites.push({ kind: "assignment", receiver: receiver.text, field: token(field), write: span(statement),
        beforeRead, binding: allocation?.binding ?? null });
      if (beforeRead && (allocation?.keys.has(field.text) !== true || write.questionDotToken !== undefined)) {
        gaps.push({ reason: "property_write_receiver_unconfirmed", span: span(write) });
      }
    } else if (ts.isReturnStatement(statement) && statement.expression === anchor) {
      const allocation = allocations.get(read.receiver.decoded);
      receiver = allocation?.binding ?? null;
      if (allocation?.keys.has(symbol) !== true) {
        gaps.push({ reason: "own_data_allocation_unconfirmed", span: read.whole });
      }
    } else {
      if (beforeRead || (statement.getStart(ast) <= offset && offset < statement.end)) {
        gaps.push({ reason: "property_statement_out_of_slice", span: span(statement) });
      }
      recordUnmodeledWrites(statement, beforeRead);
    }
  }
  if (ts.isPropertyAccessChain(anchor) || !body.statements.some(statement => ts.isReturnStatement(statement) && statement.expression === anchor)) {
    gaps.push({ reason: "property_read_context_out_of_slice", span: read.whole });
  }
  if (gaps.length === 0 && receiver !== null) onWindow?.({ receipt, read, receiver, region, sites });
  let current: string | undefined;
  const finalRead = await observeTsJsSymbolEvidenceFile({ repo, scope: [file], file, maxBytes: sourceLimit,
    receiveSource(source) { current = source; } });
  trace.freshness = finalRead.status !== "observed" || current === undefined ? "unavailable" : current === text ? "current" : "changed";
  if (trace.freshness !== "current") gaps.push({
    reason: trace.freshness === "changed" ? "property_source_changed" : "property_source_unavailable", span: read.whole });
  return { ...base, status: gaps.length === 0 ? "observed" : "incomplete", read, receiver, region,
    sites, gaps };
}
