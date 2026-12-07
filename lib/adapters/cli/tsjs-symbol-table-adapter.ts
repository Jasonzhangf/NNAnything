// TypeScript / JavaScript single-file symbol-table adapter.
//
// Backend is exactly the repository-pinned `typescript` compiler AST
// (`ts.createSourceFile`), so no external binary and no extra npm dependency is
// required. File discovery and public CLI wiring are owned by the public entry;
// this module processes an explicit list of repo-relative source files.
//
// Hard constraints honoured here:
//  - zero recursive AST walk: every traversal and binding scan uses an explicit
//    heap-allocated stack, so the JS call stack depth stays O(1);
//  - `setParentNodes: false`, one file at a time, AST dropped before the next;
//  - 1-based Unicode code-point line/column spans (`Array.from`);
//  - same-name declarations are never merged; parse failures never report an
//    empty table as success.

import { lstat, opendir, readFile, readdir, realpath } from "node:fs/promises";
import { readConfinedSource, readSourceWithinLimit } from "./source-path.js";
import path from "node:path";

import ts from "typescript";

import {
  isTypeScriptSourceName,
  projectTsJsSymbolTableResult,
  spanKey,
  symbolIdFor,
  validateTsJsSymbolRequest,
  type TsJsCoverageRecord,
  type TsJsConstantComputedPropertyObservation,
  type TsJsDeclaredIn,
  type TsJsDynamicMemberBoundary,
  type TsJsModuleSystem,
  type TsJsNameSpanSource,
  type TsJsOwnerKind,
  type TsJsParseError,
  type TsJsParseErrorFile,
  type TsJsParserRecord,
  type TsJsInlineCallableIdentity,
  type TsJsLexicalCallSiteBindingObservation,
  type TsJsLexicalCallSiteBindingUnresolvedReason,
  type TsJsReadReceipt,
  type TsJsRuntimeCallableTable,
  type TsJsRuntimeSelectorGap,
  type TsJsRuntimeSelectorObservation,
  type TsJsRuntimeSelectorRoleFact,
  type TsJsStaticSelectedSelectorObservation,
  type TsJsSpan,
  type TsJsSymbolKind,
  type TsJsSymbolRecord,
  type TsJsSymbolTableOutcome,
  type TsJsSymbolTableRequest,
  type TsJsVisibility,
} from "../../filters/tsjs-symbol-table-policy.js";

type SymbolDraft = Omit<TsJsSymbolRecord, "symbolId" | "parseStatus">;

type ExtractedFile = Readonly<{
  symbols: readonly SymbolDraft[];
  callGraphEntryDeclarations: readonly SymbolDraft[];
  boundaries: readonly TsJsDynamicMemberBoundary[];
  parseErrors: readonly TsJsParseError[];
  moduleSystem: TsJsModuleSystem;
  runtimeSelectorIndex: RuntimeSelectorFileIndex;
  lexicalIndex: LexicalFileIndex;
}>;

type RuntimeImportDraft = Readonly<{
  localName: string;
  importedName: string;
  moduleSpecifier: string;
  ref: string;
}>;

type RuntimeHelperShape = Readonly<{
  tableName: string;
  selectorParam: string;
  returnRef: string;
}>;

type RuntimeAliasDraft = Readonly<{
  name: string;
  initializerName: string;
  start: number;
  ref: string;
}>;

type RuntimeStaticAliasDraft = Readonly<{
  name: string;
  literalValue: string;
  start: number;
  ref: string;
}>;

type RuntimeConstantSelectorDraft = Readonly<{
  name: string;
  expressionRef: string;
  operandRefs: readonly [string, string];
  value: string | null;
  ref: string;
}>;

type RuntimeConstantComputedCallDraft = Readonly<{
  callSiteRef: string;
  outerStart: number;
  tableName: string;
  selectorName: string;
  callRef: string;
}>;

type RuntimeWriteDraft = Readonly<{
  name: string;
  start: number;
  ref: string;
}>;

type RuntimeCallSiteDraft = Readonly<{
  callSiteRef: string;
  outerStart: number;
  calleeName: string;
  selector:
    | Readonly<{ kind: "identifier"; name: string; ref: string }>
    | Readonly<{ kind: "string_literal"; value: string; ref: string }>
    | Readonly<{ kind: "non_identifier"; ref: string }>;
}>;

type RuntimeFunctionDraft = Readonly<{
  name: string;
  ref: string;
  exported: boolean;
  parameterNames: readonly string[];
  localBindingNames: readonly string[];
  aliases: readonly RuntimeAliasDraft[];
  staticAliases: readonly RuntimeStaticAliasDraft[];
  writes: readonly RuntimeWriteDraft[];
  hasControlPath: boolean;
  hasNestedFunction: boolean;
  hasUnsupportedWrite: boolean;
  helperShape: RuntimeHelperShape | null;
  callSites: readonly RuntimeCallSiteDraft[];
}>;

type RuntimeTableMemberDraft = Readonly<{
  name: string;
  initializerRef: string;
  callable: boolean;
  callableIdentity: TsJsInlineCallableIdentity | null;
}>;

type RuntimeTableDraft = Readonly<{
  name: string;
  ref: string;
  literalKeys: boolean;
  members: readonly RuntimeTableMemberDraft[];
}>;

type RuntimeSelectorFileIndex = Readonly<{
  file: string;
  textLength: number;
  lineCount: number;
  imports: readonly RuntimeImportDraft[];
  functions: readonly RuntimeFunctionDraft[];
  tables: readonly RuntimeTableDraft[];
  mutations: readonly RuntimeWriteDraft[];
  constantSelectors: readonly RuntimeConstantSelectorDraft[];
  constantComputedCalls: readonly RuntimeConstantComputedCallDraft[];
}>;

type ScopeKind = "sourceFile" | "module" | "function" | "block";

type ScopeFrame = Readonly<{
  kind: ScopeKind;
  localBindings: ReadonlySet<string>;
}>;

type Ctx = Readonly<{
  scopes: readonly ScopeFrame[];
  labels: readonly string[];
  ownerType: string | null;
  ownerKind: TsJsOwnerKind;
  container: TsJsDeclaredIn;
}>;

type Work = Readonly<{
  node: ts.Node;
  ctx: Ctx;
}>;

// ---------------------------------------------------------------------------
// Binding and scope collection (explicit heap stacks, zero recursion).
// ---------------------------------------------------------------------------

function isVarHoistBoundary(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isClassStaticBlockDeclaration(node) ||
    ts.isModuleBlock(node)
  );
}

function isScopeCreatingNode(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isModuleBlock(node) ||
    isVarHoistBoundary(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node) ||
    ts.isBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isCatchClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node)
  );
}

export function collectBindingNames(rootName: ts.BindingName, out: Set<string>): void {
  const stack: ts.BindingName[] = [rootName];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (ts.isIdentifier(current)) {
      out.add(current.text);
    } else if (ts.isObjectBindingPattern(current)) {
      for (let index = current.elements.length - 1; index >= 0; index -= 1) {
        const element = current.elements[index];
        if (element !== undefined) stack.push(element.name);
      }
    } else if (ts.isArrayBindingPattern(current)) {
      for (let index = current.elements.length - 1; index >= 0; index -= 1) {
        const element = current.elements[index];
        if (element !== undefined && ts.isBindingElement(element)) stack.push(element.name);
      }
    }
  }
}

/**
 * Collect the leaf identifiers of a binding name together with the node that
 * owns each binding. A direct identifier is owned by `baseOwner` (the
 * VariableDeclaration); a destructuring leaf is owned by its BindingElement.
 */
function collectBindingLeaves(
  rootName: ts.BindingName,
  baseOwner: ts.Node,
  out: { name: ts.Identifier; owner: ts.Node }[],
): void {
  const stack: { name: ts.BindingName; owner: ts.Node }[] = [{ name: rootName, owner: baseOwner }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    const { name, owner } = current;
    if (ts.isIdentifier(name)) {
      out.push({ name, owner });
    } else if (ts.isObjectBindingPattern(name)) {
      for (let index = name.elements.length - 1; index >= 0; index -= 1) {
        const element = name.elements[index];
        if (element !== undefined) stack.push({ name: element.name, owner: element });
      }
    } else if (ts.isArrayBindingPattern(name)) {
      for (let index = name.elements.length - 1; index >= 0; index -= 1) {
        const element = name.elements[index];
        if (element !== undefined && ts.isBindingElement(element)) {
          stack.push({ name: element.name, owner: element });
        }
      }
    }
  }
}

function collectHoistedVarBindings(root: ts.Node, out: Set<string>): void {
  const stack: ts.Node[] = [];
  ts.forEachChild(root, child => {
    stack.push(child);
  });
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    if (isVarHoistBoundary(current)) continue;
    if (
      ts.isVariableDeclarationList(current) &&
      (current.flags & ts.NodeFlags.BlockScoped) === 0
    ) {
      for (const declaration of current.declarations) {
        collectBindingNames(declaration.name, out);
      }
    }
    ts.forEachChild(current, grandChild => {
      stack.push(grandChild);
    });
  }
}

function collectStatementListLexicalBindings(
  statements: readonly ts.Statement[],
  out: Set<string>,
): void {
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      if ((statement.declarationList.flags & ts.NodeFlags.BlockScoped) !== 0) {
        for (const declaration of statement.declarationList.declarations) {
          collectBindingNames(declaration.name, out);
        }
      }
    } else if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) &&
      statement.name !== undefined
    ) {
      out.add(statement.name.text);
    } else if (ts.isImportDeclaration(statement) && statement.importClause !== undefined) {
      const clause = statement.importClause;
      if (clause.name !== undefined) out.add(clause.name.text);
      if (clause.namedBindings !== undefined) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          out.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) out.add(element.name.text);
        }
      }
    } else if (ts.isImportEqualsDeclaration(statement)) {
      out.add(statement.name.text);
    }
  }
}

function createScopeFrame(node: ts.Node): ScopeFrame {
  const bindings = new Set<string>();
  const isHoistRoot = ts.isSourceFile(node) || ts.isModuleBlock(node) || isVarHoistBoundary(node);

  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node)) &&
    node.name !== undefined &&
    ts.isIdentifier(node.name)
  ) {
    bindings.add(node.name.text);
  }

  if (ts.isFunctionLike(node) && "parameters" in node) {
    for (const parameter of node.parameters) {
      collectBindingNames(parameter.name, bindings);
    }
  }

  if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
    collectBindingNames(node.variableDeclaration.name, bindings);
  }

  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer !== undefined &&
    ts.isVariableDeclarationList(node.initializer) &&
    (node.initializer.flags & ts.NodeFlags.BlockScoped) !== 0
  ) {
    for (const declaration of node.initializer.declarations) {
      collectBindingNames(declaration.name, bindings);
    }
  }

  if (
    ts.isSourceFile(node) ||
    ts.isModuleBlock(node) ||
    ts.isBlock(node) ||
    ts.isClassStaticBlockDeclaration(node)
  ) {
    collectStatementListLexicalBindings(
      ts.isClassStaticBlockDeclaration(node) ? node.body.statements : node.statements,
      bindings,
    );
  } else if (ts.isCaseBlock(node)) {
    for (const clause of node.clauses) {
      collectStatementListLexicalBindings(clause.statements, bindings);
    }
  }

  if (isHoistRoot) collectHoistedVarBindings(node, bindings);

  const kind: ScopeKind = ts.isSourceFile(node)
    ? "sourceFile"
    : ts.isModuleBlock(node)
      ? "module"
      : isHoistRoot
        ? "function"
        : "block";
  return Object.freeze({ kind, localBindings: bindings });
}

function isUnshadowedCjsRoot(rootName: "module" | "exports", scopes: readonly ScopeFrame[]): boolean {
  for (const frame of scopes) {
    if (frame.localBindings.has(rootName)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 1-based code-point line/column spans.
// ---------------------------------------------------------------------------

function computeLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineIndexFor(lineStarts: readonly number[], position: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  let answer = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= position) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

function makeSpanFn(sourceText: string, lineStarts: readonly number[]) {
  return (start: number, end: number): TsJsSpan => {
    const startLineIndex = lineIndexFor(lineStarts, start);
    const endLineIndex = lineIndexFor(lineStarts, end);
    const startLineStart = lineStarts[startLineIndex] ?? 0;
    const endLineStart = lineStarts[endLineIndex] ?? 0;
    const startCol = Array.from(sourceText.slice(startLineStart, start)).length + 1;
    const endCol = Array.from(sourceText.slice(endLineStart, end)).length + 1;
    return Object.freeze({
      startLine: startLineIndex + 1,
      startCol,
      endLine: endLineIndex + 1,
      endCol,
    });
  };
}

function codePointOffset(text: string, start: number, end: number, column: number): number | null {
  if (!Number.isSafeInteger(column) || column < 1) return null;
  const characters = Array.from(text.slice(start, end));
  return column <= characters.length + 1 ? start + characters.slice(0, column - 1).join("").length : null;
}

/** Translate an editor position without changing the producer's LF-based references. */
export function tsJsLexicalPosition(text: string, position: { line: number; column: number }):
  { line: number; column: number } | null {
  const offset = editorOffset(text, position);
  if (offset === null) return null;
  const span = makeSpanFn(text, computeLineStarts(text))(offset, offset);
  return { line: span.startLine, column: span.startCol };
}

export function tsJsLexicalSpan(text: string, editor: TsJsSpan): TsJsSpan | null {
  const start = editorOffset(text, { line: editor.startLine, column: editor.startCol });
  const end = editorOffset(text, { line: editor.endLine, column: editor.endCol });
  return start === null || end === null ? null : makeSpanFn(text, computeLineStarts(text))(start, end);
}

export function editorOffset(text: string, position: { line: number; column: number }): number | null {
  let line = 1;
  let start = 0;
  let end = text.length;
  for (const boundary of text.matchAll(/\r\n|[\r\n\u2028\u2029]/gu)) {
    if (line === position.line) {
      end = boundary.index;
      break;
    }
    start = boundary.index + boundary[0].length;
    line += 1;
  }
  if (line !== position.line) return null;
  return codePointOffset(text, start, end, position.column);
}

/** Resolve a producer span against the exact text read by an evidence consumer. */
export function tsJsCodePointOffsets(text: string, span: TsJsSpan): { offset: number; endOffset: number } | null {
  const lines = computeLineStarts(text);
  function offsetAt(line: number, column: number): number | null {
    if (!Number.isSafeInteger(line) || line < 1) return null;
    const start = lines[line - 1];
    if (start === undefined) return null;
    const next = lines[line];
    return codePointOffset(text, start, next === undefined ? text.length : next - 1, column);
  }
  const offset = offsetAt(span.startLine, span.startCol);
  const endOffset = offsetAt(span.endLine, span.endCol);
  return offset === null || endOffset === null || offset >= endOffset ? null : { offset, endOffset };
}

// ---------------------------------------------------------------------------
// Small AST helpers.
// ---------------------------------------------------------------------------

function scriptKindFor(relFile: string): ts.ScriptKind {
  if (relFile.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (relFile.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (relFile.endsWith(".js") || relFile.endsWith(".mjs") || relFile.endsWith(".cjs")) {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

function languageVariantFor(kind: ts.ScriptKind): ts.LanguageVariant {
  return kind === ts.ScriptKind.TSX || kind === ts.ScriptKind.JSX
    ? ts.LanguageVariant.JSX
    : ts.LanguageVariant.Standard;
}

function stripParensAndAssertions(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (let guard = 0; guard < 64; guard += 1) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isSatisfiesExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
  return current;
}

function leftmostIdentifier(expression: ts.Expression): string | null {
  let current: ts.Expression = expression;
  for (let guard = 0; guard < 4096; guard += 1) {
    if (ts.isIdentifier(current)) return current.text;
    if (ts.isPropertyAccessExpression(current) || ts.isElementAccessExpression(current)) {
      current = current.expression;
      continue;
    }
    return null;
  }
  return null;
}

function childNodesOf(node: ts.Node): readonly ts.Node[] {
  const children: ts.Node[] = [];
  ts.forEachChild(node, child => {
    children.push(child);
  });
  return children;
}

function descendantsOf(root: ts.Node, includeRoot = false): readonly ts.Node[] {
  const nodes: ts.Node[] = includeRoot ? [root] : [...childNodesOf(root)];
  const out: ts.Node[] = [];
  while (nodes.length > 0) {
    const current = nodes.pop();
    if (current === undefined) continue;
    out.push(current);
    for (const child of childNodesOf(current)) nodes.push(child);
  }
  return out;
}

function isRuntimeControlPathNode(node: ts.Node): boolean {
  return (
    ts.isIfStatement(node) ||
    ts.isSwitchStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isTryStatement(node)
  );
}

function isRuntimeFunctionLikeNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function runtimeRef(kind: string, file: string, span: TsJsSpan): string {
  return `${kind}:${file}@${spanKey(span)}`;
}

function runtimeBindingsFrom(node: ts.Node, out: Set<string>): void {
  if (ts.isVariableDeclaration(node)) {
    collectBindingNames(node.name, out);
  } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) && node.name !== undefined) {
    out.add(node.name.text);
  } else if (ts.isModuleDeclaration(node)) {
    out.add(node.name.text);
  } else if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
    collectBindingNames(node.variableDeclaration.name, out);
  } else if (ts.isFunctionLike(node) && "parameters" in node) {
    for (const parameter of node.parameters) collectBindingNames(parameter.name, out);
  }
}

/**
 * Collect the observed write targets of an assignment/update/delete target.
 * Returns false when a target shape cannot be reduced to observed bindings, so
 * the bounded caller rejects the whole shape instead of dropping a write.
 */
function collectRuntimeWriteNames(node: ts.Node, out: string[]): boolean {
  if (ts.isIdentifier(node)) {
    out.push(node.text);
    return true;
  }
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const name = leftmostIdentifier(node);
    if (name === null) return false;
    out.push(name);
    return true;
  }
  if (ts.isParenthesizedExpression(node)) {
    return collectRuntimeWriteNames(node.expression, out);
  }
  if (ts.isArrayLiteralExpression(node)) {
    let resolved = true;
    for (const element of node.elements) {
      if (ts.isOmittedExpression(element)) continue;
      const target: ts.Node = ts.isSpreadElement(element) ? element.expression : element;
      if (!collectRuntimeWriteNames(target, out)) resolved = false;
    }
    return resolved;
  }
  if (ts.isObjectLiteralExpression(node)) {
    let resolved = true;
    for (const property of node.properties) {
      if (ts.isShorthandPropertyAssignment(property)) {
        out.push(property.name.text);
      } else if (ts.isPropertyAssignment(property)) {
        if (!collectRuntimeWriteNames(property.initializer, out)) resolved = false;
      } else if (ts.isSpreadAssignment(property)) {
        if (!collectRuntimeWriteNames(property.expression, out)) resolved = false;
      } else {
        resolved = false;
      }
    }
    return resolved;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return collectRuntimeWriteNames(node.left, out);
  }
  return false;
}

function pushRuntimeWrites(
  writes: RuntimeWriteDraft[],
  target: ts.Node,
  owner: ts.Node,
  file: string,
  sf: ts.SourceFile,
  spanOf: (start: number, end: number) => TsJsSpan,
): boolean {
  const names: string[] = [];
  const resolved = collectRuntimeWriteNames(target, names);
  const start = owner.getStart(sf);
  const ref = runtimeRef("write", file, spanOf(start, owner.getEnd()));
  for (const name of names) writes.push({ name, start, ref });
  return resolved;
}

function isRuntimeAssignmentExpression(node: ts.BinaryExpression): boolean {
  return (
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.MinusEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.AsteriskEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.SlashEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.PercentEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.LessThanLessThanEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.AmpersandEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.BarEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.CaretEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken
  );
}

function collectRuntimeFunction(
  node: ts.FunctionDeclaration,
  sf: ts.SourceFile,
  spanOf: (start: number, end: number) => TsJsSpan,
): RuntimeFunctionDraft {
  const body = node.body;
  const parameterNames: string[] = [];
  for (const parameter of node.parameters) {
    if (ts.isIdentifier(parameter.name)) parameterNames.push(parameter.name.text);
  }
  if (body === undefined) {
    return Object.freeze({
      name: node.name?.text ?? "",
      ref: runtimeRef("function", sf.fileName, spanOf(node.getStart(sf), node.getEnd())),
      exported: modifierSet(node).has("export"),
      parameterNames: Object.freeze(parameterNames),
      localBindingNames: Object.freeze([]),
      aliases: Object.freeze([]),
      staticAliases: Object.freeze([]),
      writes: Object.freeze([]),
      hasControlPath: false,
      hasNestedFunction: false,
      hasUnsupportedWrite: false,
      helperShape: null,
      callSites: Object.freeze([]),
    });
  }

  const descendants = descendantsOf(body);
  const localBindings = new Set<string>();
  for (const parameter of node.parameters) collectBindingNames(parameter.name, localBindings);
  for (const descendant of descendants) runtimeBindingsFrom(descendant, localBindings);

  const aliases: RuntimeAliasDraft[] = [];
  const staticAliases: RuntimeStaticAliasDraft[] = [];
  const writes: RuntimeWriteDraft[] = [];
  let hasUnsupportedWrite = false;
  for (const statement of body.statements) {
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.initializer !== undefined &&
        ts.isIdentifier(declaration.initializer)
      ) {
        const span = spanOf(declaration.getStart(sf), declaration.getEnd());
        aliases.push({
          name: declaration.name.text,
          initializerName: declaration.initializer.text,
          start: declaration.getStart(sf),
          ref: runtimeRef("alias", sf.fileName, span),
        });
      }
    }
  }
  for (const descendant of descendants) {
    if (
      !ts.isVariableStatement(descendant) ||
      (descendant.declarationList.flags & ts.NodeFlags.Const) === 0
    ) {
      continue;
    }
    for (const declaration of descendant.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
      const initializer = stripParensAndAssertions(declaration.initializer);
      const span = spanOf(declaration.getStart(sf), declaration.getEnd());
      if (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) {
        staticAliases.push({
          name: declaration.name.text,
          literalValue: initializer.text,
          start: declaration.getStart(sf),
          ref: runtimeRef("alias", sf.fileName, span),
        });
      }
    }
  }
  for (const descendant of descendants) {
    if (ts.isBinaryExpression(descendant) && isRuntimeAssignmentExpression(descendant)) {
      if (!pushRuntimeWrites(writes, descendant.left, descendant, sf.fileName, sf, spanOf)) {
        hasUnsupportedWrite = true;
      }
    }
    if (ts.isPrefixUnaryExpression(descendant) || ts.isPostfixUnaryExpression(descendant)) {
      if (!pushRuntimeWrites(writes, descendant.operand, descendant, sf.fileName, sf, spanOf)) {
        hasUnsupportedWrite = true;
      }
    }
    if (ts.isDeleteExpression(descendant)) {
      if (!pushRuntimeWrites(writes, descendant.expression, descendant, sf.fileName, sf, spanOf)) {
        hasUnsupportedWrite = true;
      }
    }
  }

  let helperShape: RuntimeHelperShape | null = null;
  if (
    node.parameters.length === 1 &&
    node.parameters[0] !== undefined &&
    ts.isIdentifier(node.parameters[0].name) &&
    body.statements.length === 1 &&
    ts.isReturnStatement(body.statements[0]!)
  ) {
    const statement = body.statements[0]!;
    const expression = statement.expression;
    const parameterName = node.parameters[0]?.name;
    if (
      expression !== undefined &&
      ts.isElementAccessExpression(expression) &&
      ts.isIdentifier(expression.expression) &&
      ts.isIdentifier(expression.argumentExpression) &&
      parameterName !== undefined &&
      ts.isIdentifier(parameterName) &&
      expression.argumentExpression.text === parameterName.text
    ) {
      helperShape = Object.freeze({
        tableName: expression.expression.text,
        selectorParam: parameterName.text,
        returnRef: runtimeRef("selector-use", sf.fileName, spanOf(expression.getStart(sf), expression.getEnd())),
      });
    }
  }

  const callSites: RuntimeCallSiteDraft[] = [];
  for (const descendant of descendants) {
    if (!ts.isCallExpression(descendant) || !ts.isCallExpression(descendant.expression)) continue;
    const innerCall = descendant.expression;
    if (!ts.isIdentifier(innerCall.expression)) continue;
    const outerSpan = spanOf(descendant.getStart(sf), descendant.getEnd());
    const selector = innerCall.arguments.length === 1
      ? innerCall.arguments[0]
      : undefined;
    const selectorDraft =
      selector !== undefined &&
      (ts.isStringLiteral(selector) || ts.isNoSubstitutionTemplateLiteral(selector))
        ? Object.freeze({
            kind: "string_literal" as const,
            value: selector.text,
            ref: runtimeRef("selector", sf.fileName, spanOf(selector.getStart(sf), selector.getEnd())),
          })
        : selector !== undefined && ts.isIdentifier(selector)
        ? Object.freeze({
            kind: "identifier" as const,
            name: selector.text,
            ref: runtimeRef("selector", sf.fileName, spanOf(selector.getStart(sf), selector.getEnd())),
          })
        : Object.freeze({
            kind: "non_identifier" as const,
            ref: runtimeRef("selector", sf.fileName, selector !== undefined ? spanOf(selector.getStart(sf), selector.getEnd()) : outerSpan),
          });
    callSites.push({
      callSiteRef: runtimeRef("call", sf.fileName, outerSpan),
      outerStart: descendant.getStart(sf),
      calleeName: innerCall.expression.text,
      selector: selectorDraft,
    });
  }

  return Object.freeze({
    name: node.name?.text ?? "",
    ref: runtimeRef("function", sf.fileName, spanOf(node.getStart(sf), node.getEnd())),
    exported: modifierSet(node).has("export"),
    parameterNames: Object.freeze(parameterNames),
    localBindingNames: Object.freeze([...localBindings]),
    aliases: Object.freeze(aliases),
    staticAliases: Object.freeze(staticAliases),
    writes: Object.freeze(writes),
    hasControlPath: descendants.some(isRuntimeControlPathNode),
    hasNestedFunction: descendants.some(isRuntimeFunctionLikeNode),
    hasUnsupportedWrite,
    helperShape,
    callSites: Object.freeze(callSites),
  });
}

function runtimeTableDraftFor(
  declaration: ts.VariableDeclaration,
  isConst: boolean,
  sf: ts.SourceFile,
  spanOf: (start: number, end: number) => TsJsSpan,
): RuntimeTableDraft | null {
  if (
    !isConst ||
    !ts.isIdentifier(declaration.name) ||
    declaration.initializer === undefined ||
    !ts.isObjectLiteralExpression(stripParensAndAssertions(declaration.initializer))
  ) {
    return null;
  }
  const objectLiteral = stripParensAndAssertions(declaration.initializer) as ts.ObjectLiteralExpression;
  const members: RuntimeTableMemberDraft[] = [];
  let literalKeys = true;
  for (const property of objectLiteral.properties) {
    if (ts.isShorthandPropertyAssignment(property)) {
      const span = spanOf(property.name.getStart(sf), property.name.getEnd());
      members.push({
        name: property.name.text,
        initializerRef: runtimeRef("member", sf.fileName, span),
        callable: false,
        callableIdentity: null,
      });
      continue;
    }
    if (!ts.isPropertyAssignment(property)) {
      literalKeys = false;
      continue;
    }
    const name = staticMemberName(property.name);
    if (name === null) {
      literalKeys = false;
      continue;
    }
    const initializer = stripParensAndAssertions(property.initializer);
    const span = spanOf(initializer.getStart(sf), initializer.getEnd());
    const callable = ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer);
    const syntaxKind = ts.isArrowFunction(initializer)
      ? "arrow_function"
      : ts.isFunctionExpression(initializer)
        ? "function_expression"
        : null;
    members.push({
      name,
      initializerRef: runtimeRef("member", sf.fileName, span),
      callable,
      callableIdentity: syntaxKind === null
        ? null
        : Object.freeze({
            declarationRef: runtimeRef(`callable.${syntaxKind}`, sf.fileName, span),
            moduleRef: sf.fileName,
            span,
            syntaxKind,
          }),
    });
  }
  return Object.freeze({
    name: declaration.name.text,
    ref: runtimeRef("table", sf.fileName, spanOf(declaration.getStart(sf), declaration.getEnd())),
    literalKeys,
    members: Object.freeze(members),
  });
}

function collectRuntimeImports(sf: ts.SourceFile, spanOf: (start: number, end: number) => TsJsSpan): readonly RuntimeImportDraft[] {
  const imports: RuntimeImportDraft[] = [];
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause === undefined) continue;
    const clause = statement.importClause;
    if (clause.isTypeOnly) continue;
    const span = spanOf(statement.getStart(sf), statement.getEnd());
    const ref = runtimeRef("import", sf.fileName, span);
    if (clause.name !== undefined) {
      imports.push({ localName: clause.name.text, importedName: "default", moduleSpecifier: statement.moduleSpecifier.text, ref });
    }
    if (clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        if (element.isTypeOnly) continue;
        imports.push({
          localName: element.name.text,
          importedName: element.propertyName?.text ?? element.name.text,
          moduleSpecifier: statement.moduleSpecifier.text,
          ref,
        });
      }
    }
  }
  return Object.freeze(imports);
}

function constantStringOf(expression: ts.Expression): string | null {
  const value = stripParensAndAssertions(expression);
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
    return value.text;
  }
  return null;
}

function runtimeTopLevelConstantSelectors(
  sf: ts.SourceFile,
  spanOf: (start: number, end: number) => TsJsSpan,
): readonly RuntimeConstantSelectorDraft[] {
  const selectors: RuntimeConstantSelectorDraft[] = [];
  for (const statement of sf.statements) {
    if (
      !ts.isVariableStatement(statement)
      || (statement.declarationList.flags & ts.NodeFlags.Const) === 0
    ) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        !ts.isIdentifier(declaration.name)
        || declaration.initializer === undefined
      ) continue;
      const expression = stripParensAndAssertions(declaration.initializer);
      if (!ts.isBinaryExpression(expression) || expression.operatorToken.kind !== ts.SyntaxKind.PlusToken) {
        continue;
      }
      const left = constantStringOf(expression.left);
      const right = constantStringOf(expression.right);
      const span = spanOf(expression.getStart(sf), expression.getEnd());
      selectors.push(Object.freeze({
        name: declaration.name.text,
        expressionRef: runtimeRef("selector-expression", sf.fileName, span),
        operandRefs: Object.freeze([
          runtimeRef("selector-operand", sf.fileName, spanOf(expression.left.getStart(sf), expression.left.getEnd())),
          runtimeRef("selector-operand", sf.fileName, spanOf(expression.right.getStart(sf), expression.right.getEnd())),
        ]) as readonly [string, string],
        value: left === null || right === null ? null : left + right,
        ref: runtimeRef("selector-declaration", sf.fileName, spanOf(declaration.getStart(sf), declaration.getEnd())),
      }));
    }
  }
  return Object.freeze(selectors);
}

function runtimeTopLevelConstantComputedCalls(
  sf: ts.SourceFile,
  spanOf: (start: number, end: number) => TsJsSpan,
): readonly RuntimeConstantComputedCallDraft[] {
  const calls: RuntimeConstantComputedCallDraft[] = [];
  const stack: ts.Node[] = [...childNodesOf(sf)];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    if (ts.isFunctionLike(node)) continue;
    if (
      ts.isCallExpression(node)
      && ts.isCallExpression(node.expression)
      && ts.isElementAccessExpression(node.expression.expression)
    ) {
      const member = node.expression.expression;
      if (
        ts.isIdentifier(member.expression)
        && member.argumentExpression !== undefined
        && ts.isIdentifier(member.argumentExpression)
      ) {
        const outerSpan = spanOf(node.getStart(sf), node.getEnd());
        calls.push(Object.freeze({
          callSiteRef: runtimeRef("call", sf.fileName, outerSpan),
          outerStart: node.getStart(sf),
          tableName: member.expression.text,
          selectorName: member.argumentExpression.text,
          callRef: runtimeRef("call-inner", sf.fileName, spanOf(node.expression.getStart(sf), node.expression.getEnd())),
        }));
      }
    }
    stack.push(...childNodesOf(node));
  }
  return Object.freeze(calls);
}

function buildRuntimeSelectorFileIndex(
  sf: ts.SourceFile,
  sourceText: string,
  spanOf: (start: number, end: number) => TsJsSpan,
): RuntimeSelectorFileIndex {
  const functions: RuntimeFunctionDraft[] = [];
  const tables: RuntimeTableDraft[] = [];
  const constantSelectors = runtimeTopLevelConstantSelectors(sf, spanOf);
  const constantComputedCalls = runtimeTopLevelConstantComputedCalls(sf, spanOf);
  const file = sf.fileName;
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      functions.push(collectRuntimeFunction(statement, sf, spanOf));
    } else if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const declaration of statement.declarationList.declarations) {
        const table = runtimeTableDraftFor(declaration, isConst, sf, spanOf);
        if (table !== null) tables.push(table);
      }
    }
  }

  const mutations: RuntimeWriteDraft[] = [];
  for (const descendant of descendantsOf(sf)) {
    if (ts.isBinaryExpression(descendant) && isRuntimeAssignmentExpression(descendant)) {
      pushRuntimeWrites(mutations, descendant.left, descendant, file, sf, spanOf);
    } else if (ts.isDeleteExpression(descendant)) {
      pushRuntimeWrites(mutations, descendant.expression, descendant, file, sf, spanOf);
    } else if (ts.isPrefixUnaryExpression(descendant) || ts.isPostfixUnaryExpression(descendant)) {
      pushRuntimeWrites(mutations, descendant.operand, descendant, file, sf, spanOf);
    }
  }

  return Object.freeze({
    file,
    textLength: sourceText.length,
    lineCount: computeLineStarts(sourceText).length,
    imports: collectRuntimeImports(sf, spanOf),
    functions: Object.freeze(functions),
    tables: Object.freeze(tables),
    mutations: Object.freeze(mutations),
    constantSelectors,
    constantComputedCalls,
  });
}

// --- lexical call-site binding producer (request-blind) --------------------
//
// Implements design 3.1-3.4. The producer never reads request identity, gold,
// or the legacy symbolic call handle. It keys the call site on the inner callee
// span, resolves the nearest applicable lexical declaration first, and only
// then falls back to a unique named import.

type LexicalImportDraft = Readonly<{
  localName: string;
  importedName: string;
  moduleSpecifierRaw: string;
  importDeclarationRef: string;
  typeOnly: boolean;
}>;

type LexicalDeclDraft = Readonly<{
  name: string;
  ref: string;
  span: TsJsSpan;
  nameSpan: TsJsSpan | null;
  kind: TsJsSymbolKind;
}>;

type LexicalCallDraft = Readonly<{
  calleeName: string;
  calleeSpan: TsJsSpan;
  outerSpan: TsJsSpan | null;
  topLevelCallerRef: string | null;
  nearestScopeDeclarations: readonly LexicalDeclDraft[];
}>;

type LexicalFileIndex = Readonly<{
  file: string;
  textLength: number;
  lineCount: number;
  imports: readonly LexicalImportDraft[];
  calls: readonly LexicalCallDraft[];
  anchor: ReferenceAnchor | null;
  localDeclarations: readonly LexicalDeclDraft[];
  namedDeclarations?: readonly NamedDeclarationObservation[];
  namedReferenceTokens?: readonly TsJsNamedReferenceToken[];
}>;

export type TsJsNamedReferenceToken = ReferenceAnchor & {
  readonly start: number;
  readonly end: number;
  readonly editorSpan: TsJsSpan;
  readonly sourceToken: string;
  readonly staticKey: boolean;
  readonly dotPropertyName: boolean;
};

interface NamedDeclarationObservation {
  readonly name: string;
  readonly sourceToken: string;
  readonly kind: "variable" | "parameter" | "function" | "class" | "enum" | "interface" | "type_alias";
  readonly span: TsJsSpan;
  readonly nameSpan: TsJsSpan;
}

type ReferenceAnchor = Readonly<{
  name: string;
  span: TsJsSpan;
  role: "value" | "type" | "unsupported";
  nearest: readonly LexicalDeclDraft[];
}>;

function bindingNameIdentifiersOf(name: ts.BindingName): readonly ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  const out: ts.Identifier[] = [];
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) {
        for (const identifier of bindingNameIdentifiersOf(element.name)) out.push(identifier);
      }
    }
  }
  return out;
}

function bindingNameTextsOf(name: ts.BindingName): readonly string[] {
  return bindingNameIdentifiersOf(name).map(identifier => identifier.text);
}

function lexicalDeclDraft(
  name: string,
  node: ts.Node,
  sf: ts.SourceFile,
  spanOf: (s: number, e: number) => TsJsSpan,
): LexicalDeclDraft {
  const span = spanOf(node.getStart(sf), node.getEnd());
  const nameNode = (node as ts.NamedDeclaration).name;
  const kind = ts.isClassDeclaration(node) ? "class" : ts.isEnumDeclaration(node) ? "enum"
    : ts.isFunctionLike(node) ? "function" : "variable";
  return Object.freeze({
    name,
    ref: runtimeRef("lexical", sf.fileName, span),
    span,
    nameSpan: nameNode && ts.isIdentifier(nameNode) ? spanOf(nameNode.getStart(sf), nameNode.getEnd()) : null,
    kind,
  });
}

function collectLexicalImportsOf(
  sf: ts.SourceFile,
  spanOf: (s: number, e: number) => TsJsSpan,
  includeTypes = false,
): readonly LexicalImportDraft[] {
  const imports: LexicalImportDraft[] = [];
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (clause === undefined || (clause.isTypeOnly && !includeTypes)) continue;
    const importDeclarationRef = runtimeRef(
      "import",
      sf.fileName,
      spanOf(statement.getStart(sf), statement.getEnd()),
    );
    if (clause.name !== undefined) {
      imports.push(Object.freeze({
        localName: clause.name.text,
        importedName: "default",
        moduleSpecifierRaw: statement.moduleSpecifier.text,
        importDeclarationRef,
        typeOnly: clause.isTypeOnly,
      }));
    }
    if (clause.namedBindings !== undefined && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        if (element.isTypeOnly && !includeTypes) continue;
        imports.push(Object.freeze({
          localName: element.name.text,
          importedName: element.propertyName?.text ?? element.name.text,
          moduleSpecifierRaw: statement.moduleSpecifier.text,
          importDeclarationRef,
          typeOnly: clause.isTypeOnly || element.isTypeOnly,
        }));
      }
    }
  }
  return Object.freeze(imports);
}

// Block-scoped kinds: function, class, enum, let, const. `var` is excluded and
// collected separately by the enclosing function/module scope.
function collectBlockScopedDecls(
  statements: readonly ts.Statement[],
  sf: ts.SourceFile,
  spanOf: (s: number, e: number) => TsJsSpan,
): readonly LexicalDeclDraft[] {
  const out: LexicalDeclDraft[] = [];
  for (const statement of statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      out.push(lexicalDeclDraft(statement.name.text, statement, sf, spanOf));
    } else if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
      out.push(lexicalDeclDraft(statement.name.text, statement, sf, spanOf));
    } else if (ts.isEnumDeclaration(statement)) {
      out.push(lexicalDeclDraft(statement.name.text, statement, sf, spanOf));
    } else if (ts.isVariableStatement(statement)) {
      if ((statement.declarationList.flags & ts.NodeFlags.BlockScoped) === 0) continue;
      for (const declaration of statement.declarationList.declarations) {
        for (const name of bindingNameTextsOf(declaration.name)) {
          out.push(lexicalDeclDraft(name, declaration, sf, spanOf));
        }
      }
    }
  }
  return out;
}

function collectVarDeclsRecursive(
  root: ts.Node,
  out: LexicalDeclDraft[],
  sf: ts.SourceFile,
  spanOf: (s: number, e: number) => TsJsSpan,
): void {
  const stack: ts.Node[] = [...childNodesOf(root)];
  while (stack.length > 0) {
    const child = stack.pop();
    if (child === undefined) continue;
    if (isRuntimeFunctionLikeNode(child)) continue;
    if (
      ts.isVariableDeclarationList(child) && (child.flags & ts.NodeFlags.BlockScoped) === 0
    ) {
      for (const declaration of child.declarations) {
        for (const name of bindingNameTextsOf(declaration.name)) {
          out.push(lexicalDeclDraft(name, declaration, sf, spanOf));
        }
      }
    }
    for (const grandchild of childNodesOf(child)) stack.push(grandchild);
  }
}

function topLevelFunctionImplementations(sf: ts.SourceFile) {
  const implementations = new Map<string, ts.FunctionDeclaration | null>();
  if (!sf.isDeclarationFile) {
    for (const statement of sf.statements) {
      if (!ts.isFunctionDeclaration(statement) || statement.name === undefined || statement.body === undefined
        || (ts.getCombinedModifierFlags(statement) & ts.ModifierFlags.Ambient) !== 0) continue;
      const name = statement.name.text;
      implementations.set(name, implementations.has(name) ? null : statement);
    }
  }
  return implementations;
}

export function isTsJsPositionWrite(node: ts.Node, parentOf: (child: ts.Node) => ts.Node | undefined): boolean {
  let child = node;
  let parent = parentOf(child);
  while (parent !== undefined && (
    ((ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent)
      || ts.isTypeAssertionExpression(parent) || ts.isSatisfiesExpression(parent)) && parent.expression === child)
    || (ts.isPropertyAssignment(parent) && parent.initializer === child)
    || (ts.isShorthandPropertyAssignment(parent) && parent.name === child)
    || ((ts.isSpreadElement(parent) || ts.isSpreadAssignment(parent)) && parent.expression === child)
    || ts.isArrayLiteralExpression(parent) || ts.isObjectLiteralExpression(parent)
  )) {
    child = parent;
    parent = parentOf(child);
  }
  if (parent === undefined) return false;
  if (ts.isBinaryExpression(parent) && parent.left === child) {
    return parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  }
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return parent.initializer === child;
  return (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && parent.operand === child
    && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken);
}

function collectLexicalObservations(
  sf: ts.SourceFile,
  spanOf: (s: number, e: number) => TsJsSpan,
  topLevelFunctions: ReadonlyMap<string, ts.FunctionDeclaration | null>,
  anchorOffset: number | null,
  declarationName?: string,
  referenceCensus = false,
) {
  const outerByInner = new Map<ts.Node, ts.CallExpression>();
  for (const descendant of descendantsOf(sf)) {
    if (ts.isCallExpression(descendant) && ts.isCallExpression(descendant.expression)) {
      outerByInner.set(descendant.expression, descendant);
    }
  }

  const scopeStack: Map<string, LexicalDeclDraft[]>[] = [];
  const calls: LexicalCallDraft[] = [];
  const declarations = new Map<string, LexicalDeclDraft>();
  const namedDeclarations: NamedDeclarationObservation[] = [];
  const namedReferenceTokens: TsJsNamedReferenceToken[] = [];
  const collectPositionFacts = anchorOffset !== null || referenceCensus;
  const parents = new Map<ts.Node, ts.Node>();
  const namedSpanOf = declarationName === undefined ? null : makeSpanFn(sf.text,
    [0, ...Array.from(sf.text.matchAll(/\r\n|[\r\n\u2028\u2029]/gu), match => match.index + match[0].length)]);
  const shorthandValues = new WeakSet<ts.Identifier>();
  let anchor: ReferenceAnchor | null = null;

  const resolveNearest = (name: string): readonly LexicalDeclDraft[] => {
    for (let index = scopeStack.length - 1; index >= 0; index -= 1) {
      const declarations = scopeStack[index]?.get(name);
      if (declarations !== undefined && declarations.length > 0) return declarations;
    }
    return [];
  };

  const addDeclaration = (
    map: Map<string, LexicalDeclDraft[]>,
    declaration: LexicalDeclDraft,
  ): void => {
    const existing = map.get(declaration.name);
    if (existing === undefined) {
      map.set(declaration.name, [declaration]);
      return;
    }
    existing.push(declaration);
  };

  const addHoistedDeclarations = (scope: Map<string, LexicalDeclDraft[]>, owner: ts.Node): void => {
    const hoisted: LexicalDeclDraft[] = [];
    collectVarDeclsRecursive(owner, hoisted, sf, spanOf);
    for (const declaration of hoisted) addDeclaration(scope, declaration);
  };

  const functionBodyScopes = new Map<ts.Block, "shared" | "separate">();

  const scopeDeclarationsFor = (node: ts.Node): Map<string, LexicalDeclDraft[]> | null => {
    if (ts.isSourceFile(node)) {
      const scope = new Map<string, LexicalDeclDraft[]>();
      for (const declaration of collectBlockScopedDecls(node.statements, node, spanOf)) {
        addDeclaration(scope, declaration);
      }
      addHoistedDeclarations(scope, node);
      return scope;
    }
    if (ts.isFunctionLike(node)) {
      const scope = new Map<string, LexicalDeclDraft[]>();
      if ("parameters" in node) {
        for (const parameter of node.parameters) {
          for (const name of bindingNameTextsOf(parameter.name)) {
            addDeclaration(scope, lexicalDeclDraft(name, parameter, sf, spanOf));
          }
        }
      }
      const body = "body" in node ? (node as { body?: ts.ConciseBody }).body : undefined;
      if (body !== undefined) {
        // Parameter expressions run before the body bindings are in scope.
        const separateBody = ts.isBlock(body) && node.parameters.some(parameter =>
          parameter.initializer !== undefined || descendantsOf(parameter.name).some(part =>
            ts.isComputedPropertyName(part) || (ts.isBindingElement(part) && part.initializer !== undefined)));
        if (ts.isBlock(body)) {
          functionBodyScopes.set(body, separateBody ? "separate" : "shared");
          if (!separateBody) {
            for (const declaration of collectBlockScopedDecls(body.statements, sf, spanOf)) {
              addDeclaration(scope, declaration);
            }
          }
        }
        if (!separateBody) addHoistedDeclarations(scope, body);
      }
      // A named expression's self-binding sits outside its parameters and body.
      if (ts.isFunctionExpression(node) && node.name !== undefined && !scope.has(node.name.text)) {
        addDeclaration(scope, lexicalDeclDraft(node.name.text, node, sf, spanOf));
      }
      return scope;
    }
    if (ts.isBlock(node) || ts.isCaseBlock(node)) {
      const bodyScope = ts.isBlock(node) ? functionBodyScopes.get(node) : undefined;
      if (bodyScope === "shared") return null;
      const statements = ts.isBlock(node) ? node.statements : node.clauses.flatMap(clause => clause.statements);
      const scope = new Map<string, LexicalDeclDraft[]>();
      for (const declaration of collectBlockScopedDecls(statements, sf, spanOf)) {
        addDeclaration(scope, declaration);
      }
      if (bodyScope === "separate") addHoistedDeclarations(scope, node);
      return scope;
    }
    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const scope = new Map<string, LexicalDeclDraft[]>();
      const initializer = node.initializer;
      if (initializer !== undefined && ts.isVariableDeclarationList(initializer)
        && (initializer.flags & ts.NodeFlags.BlockScoped) !== 0) {
        for (const declaration of initializer.declarations) {
          for (const name of bindingNameTextsOf(declaration.name)) {
            addDeclaration(scope, lexicalDeclDraft(name, declaration, sf, spanOf));
          }
        }
      }
      return scope;
    }
    if (ts.isCatchClause(node)) {
      const scope = new Map<string, LexicalDeclDraft[]>();
      if (node.variableDeclaration !== undefined) {
        for (const name of bindingNameTextsOf(node.variableDeclaration.name)) {
          addDeclaration(scope, lexicalDeclDraft(name, node.variableDeclaration, sf, spanOf));
        }
      }
      return scope;
    }
    return null;
  };

  type WalkItem = { readonly phase: "enter"; readonly node: ts.Node; readonly parent?: ts.Node; readonly topLevelCallerRef: string | null }
    | { readonly phase: "leave" };
  const stack: WalkItem[] = [{ phase: "enter", node: sf, topLevelCallerRef: null }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) continue;
    if (item.phase === "leave") {
      scopeStack.pop();
      continue;
    }
    const node = item.node;
    if (collectPositionFacts && item.parent !== undefined) parents.set(node, item.parent);
    if (namedSpanOf !== null) {
      const kind = ts.isVariableDeclaration(node) ? "variable" : ts.isParameter(node) ? "parameter"
        : ts.isFunctionDeclaration(node) ? "function" : ts.isClassDeclaration(node) ? "class"
          : ts.isEnumDeclaration(node) ? "enum" : ts.isInterfaceDeclaration(node) ? "interface"
            : ts.isTypeAliasDeclaration(node) ? "type_alias" : undefined;
      if (kind !== undefined) {
        const name = (node as ts.NamedDeclaration).name;
        const identifiers = ts.isVariableDeclaration(node) || ts.isParameter(node)
          ? bindingNameIdentifiersOf(node.name)
          : name !== undefined && ts.isIdentifier(name) ? [name] : [];
        for (const identifier of identifiers) {
          if (identifier.text !== declarationName) continue;
          namedDeclarations.push({ name: identifier.text, sourceToken: identifier.getText(sf), kind,
            span: namedSpanOf(node.getStart(sf), node.end), nameSpan: namedSpanOf(identifier.getStart(sf), identifier.end) });
        }
      }
    }
    const scope = scopeDeclarationsFor(node);
    if (scope !== null) {
      scopeStack.push(scope);
      stack.push({ phase: "leave" });
      if (collectPositionFacts) {
        for (const group of scope.values()) {
          for (const entry of group) declarations.set(`${entry.ref}:${entry.name}`, entry);
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const calleeName = node.expression.text;
      const calleeSpan = spanOf(node.getStart(sf, false), node.getEnd());
      const outer = outerByInner.get(node);
      calls.push(Object.freeze({
        calleeName,
        calleeSpan,
        outerSpan: outer === undefined ? null : spanOf(outer.getStart(sf), outer.getEnd()),
        topLevelCallerRef: item.topLevelCallerRef,
        nearestScopeDeclarations: resolveNearest(calleeName),
      }));
    }
    if (collectPositionFacts) {
      const expression = ts.isVariableDeclaration(node) ? node.initializer
        : ts.isReturnStatement(node) ? node.expression : undefined;
      if (expression !== undefined && ts.isObjectLiteralExpression(expression)) {
        for (const property of expression.properties) {
          if (ts.isShorthandPropertyAssignment(property) && property.objectAssignmentInitializer === undefined) {
            shorthandValues.add(property.name);
          }
        }
      }
    }
    if (ts.isIdentifier(node) && ((anchorOffset !== null && node.getStart(sf) <= anchorOffset && anchorOffset < node.end)
      || (referenceCensus && node.text === declarationName))) {
      const parent = item.parent;
      const role = isTsJsPositionWrite(node, child => parents.get(child)) ? "unsupported"
        : parent && ts.isTypeReferenceNode(parent) && parent.typeName === node ? "type"
        : parent && ((ts.isCallExpression(parent) && (parent.expression === node || parent.arguments.includes(node)))
          || ((ts.isReturnStatement(parent) || ts.isParenthesizedExpression(parent)) && parent.expression === node)
          || (ts.isVariableDeclaration(parent) && parent.initializer === node)
          || (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken
            && (parent.left === node || parent.right === node))
          || shorthandValues.has(node)) ? "value" : "unsupported";
      const start = node.getStart(sf);
      const observation: ReferenceAnchor = { name: node.text, span: spanOf(start, node.end), role,
        nearest: role === "value" ? resolveNearest(node.text) : [] };
      if (referenceCensus && node.text === declarationName && namedSpanOf !== null) {
        namedReferenceTokens.push({ ...observation, start, end: node.end, editorSpan: namedSpanOf(start, node.end),
          sourceToken: node.getText(sf),
          staticKey: parent !== undefined && ts.isPropertyAssignment(parent) && parent.name === node,
          dotPropertyName: parent !== undefined && ts.isPropertyAccessExpression(parent) && parent.name === node });
      }
      if (anchorOffset !== null) anchor = observation;
    }
    const children = childNodesOf(node);
    const topLevelFunction = ts.isFunctionDeclaration(node) && node.name !== undefined
      && topLevelFunctions.get(node.name.text) === node ? node : null;
    const nestedFunction = ts.isFunctionLike(node) || ts.isClassLike(node);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) stack.push({
        phase: "enter", node: child, parent: node,
        topLevelCallerRef: topLevelFunction?.body === child
          ? `decl:${sf.fileName}#top:${topLevelFunction.name!.text}`
          : nestedFunction ? null : item.topLevelCallerRef,
      });
    }
  }
  return { calls: Object.freeze(calls), anchor, localDeclarations: [...declarations.values()],
    ...(referenceCensus ? { namedReferenceTokens } : {}),
    ...(declarationName === undefined ? {} : { namedDeclarations }) };
}

function buildLexicalFileIndex(
  sf: ts.SourceFile,
  sourceText: string,
  spanOf: (s: number, e: number) => TsJsSpan,
  topLevelFunctions: ReadonlyMap<string, ts.FunctionDeclaration | null>,
  anchorOffset: number | null,
  declarationName?: string,
  referenceCensus = false,
): LexicalFileIndex {
  return Object.freeze({
    file: sf.fileName,
    textLength: sourceText.length,
    lineCount: computeLineStarts(sourceText).length,
    imports: collectLexicalImportsOf(sf, spanOf, anchorOffset !== null),
    ...collectLexicalObservations(sf, spanOf, topLevelFunctions, anchorOffset, declarationName, referenceCensus),
  });
}

type LexicalModuleResolution =
  | { readonly kind: "resolved"; readonly file: string }
  | { readonly kind: "module_not_in_read_set" }
  | { readonly kind: "ambiguous_module" };

const typescriptSourceExtensions: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

export function resolveLexicalModuleSpecifier(
  callerFile: string,
  specifier: string,
  readSet: Pick<ReadonlySet<string>, "has">,
): LexicalModuleResolution {
  if (!specifier.startsWith(".")) return { kind: "module_not_in_read_set" };
  const slashIndex = callerFile.lastIndexOf("/");
  const baseDir = slashIndex < 0 ? "" : callerFile.slice(0, slashIndex);
  const parts = `${baseDir}/${specifier}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return { kind: "module_not_in_read_set" };
      out.pop();
      continue;
    }
    out.push(part);
  }
  const base = out.join("/");
  if (base.length === 0) return { kind: "module_not_in_read_set" };
  const extension = path.posix.extname(base);
  const sourceExtensions = /\.(?:[cm]?ts|tsx)$/.test(callerFile)
    ? typescriptSourceExtensions[extension] ?? []
    : [];
  const candidates = [
    base,
    ...sourceExtensions.map(sourceExtension => base.slice(0, -extension.length) + sourceExtension),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
    `${base}/index.jsx`,
  ];
  const unique = [...new Set(candidates.filter(candidate => readSet.has(candidate)))];
  if (unique.length === 0) return { kind: "module_not_in_read_set" };
  if (unique.length > 1) return { kind: "ambiguous_module" };
  return { kind: "resolved", file: unique[0]! };
}

function makeLexicalReadReceipt(
  receiptRef: string,
  targetFile: string,
  indexByFile: ReadonlyMap<string, LexicalFileIndex>,
): TsJsReadReceipt | null {
  const index = indexByFile.get(targetFile);
  if (index === undefined) return null;
  return Object.freeze({
    receiptId: receiptRef,
    actionRef: `${receiptRef}:action`,
    action: "read_source",
    origin: "source_observation",
    outcome: "success",
    targetRef: `module:${targetFile}`,
    result: Object.freeze([`source-read:${targetFile}:module:${targetFile}`]),
    evidenceRefs: Object.freeze([receiptRef]),
    modules: Object.freeze([
      Object.freeze({
        file: index.file,
        textLength: index.textLength,
        lineCount: index.lineCount,
      }),
    ]),
  });
}

function linkLexicalCallSiteBindings(
  indexes: readonly LexicalFileIndex[],
  readSet: ReadonlySet<string>,
  workspaceImport?: TsJsSymbolTableAdapterOptions["workspaceImport"],
): readonly TsJsLexicalCallSiteBindingObservation[] {
  const indexByFile = new Map<string, LexicalFileIndex>();
  for (const index of indexes) indexByFile.set(index.file, index);

  const observations: TsJsLexicalCallSiteBindingObservation[] = [];
  for (const index of indexes) {
    const file = index.file;
    for (const call of index.calls) {
      const callSiteRef = runtimeRef("call", file, call.calleeSpan);
      const outerCallSiteRef =
        call.outerSpan === null ? null : runtimeRef("call", file, call.outerSpan);
      const matchingImports = index.imports.filter(imported => imported.localName === call.calleeName);
      const callerReceipt = makeLexicalReadReceipt(`source-read:${callSiteRef}:caller`, file, indexByFile);

      const emitUnresolved = (reason: TsJsLexicalCallSiteBindingUnresolvedReason): void => {
        if (callerReceipt === null) return;
        observations.push(Object.freeze({
          schemaVersion: "nnanything.tsjs.lexical-call-site-binding.v1",
          observationRef: `lexbind:${callSiteRef}`,
          requestRef: null,
          callerFile: file,
          callerModuleRef: `module:${file}`,
          calleeName: call.calleeName,
          calleeSpan: call.calleeSpan,
          outerSpan: call.outerSpan,
          callSiteRef,
          outerCallSiteRef,
          bindingKind: "unresolved",
          sourceName: null,
          targetName: null,
          moduleSpecifierRaw: null,
          sourceModuleFile: null,
          sourceModuleRef: null,
          targetModuleRef: null,
          importDeclarationRef: null,
          declarationRefs: Object.freeze([]),
          evidenceRefs: Object.freeze([callSiteRef, callerReceipt.receiptId]),
          unresolvedReason: reason,
          callerReadReceipt: callerReceipt,
          sourceModuleReadReceipt: null,
        }));
      };

      if (callerReceipt === null) continue;
      if (call.nearestScopeDeclarations.length > 1) {
        emitUnresolved("ambiguous_lexical_binding");
        continue;
      }
      if (call.nearestScopeDeclarations.length === 1) {
        const declaration = call.nearestScopeDeclarations[0]!;
        observations.push(Object.freeze({
          schemaVersion: "nnanything.tsjs.lexical-call-site-binding.v1",
          observationRef: `lexbind:${callSiteRef}`,
          requestRef: null,
          callerFile: file,
          callerModuleRef: `module:${file}`,
          calleeName: call.calleeName,
          calleeSpan: call.calleeSpan,
          outerSpan: call.outerSpan,
          callSiteRef,
          outerCallSiteRef,
          bindingKind: matchingImports.length > 0 ? "shadow" : "local",
          sourceName: call.calleeName,
          targetName: call.calleeName,
          moduleSpecifierRaw: null,
          sourceModuleFile: null,
          sourceModuleRef: null,
          targetModuleRef: `module:${file}`,
          importDeclarationRef: null,
          declarationRefs: Object.freeze([declaration.ref]),
          evidenceRefs: Object.freeze([callSiteRef, declaration.ref, callerReceipt.receiptId]),
          unresolvedReason: null,
          callerReadReceipt: callerReceipt,
          sourceModuleReadReceipt: null,
        }));
        continue;
      }
      if (matchingImports.length === 0) {
        emitUnresolved("no_import_binding");
        continue;
      }
      if (matchingImports.length > 1) {
        emitUnresolved("ambiguous_import_binding");
        continue;
      }

      const imported = matchingImports[0]!;
      const resolution = workspaceImport?.callerFile === file && workspaceImport.callSiteRef === callSiteRef
        && workspaceImport.specifier === imported.moduleSpecifierRaw && readSet.has(workspaceImport.targetFile)
        ? { kind: "resolved" as const, file: workspaceImport.targetFile }
        : resolveLexicalModuleSpecifier(file, imported.moduleSpecifierRaw, readSet);
      if (resolution.kind !== "resolved") {
        emitUnresolved(resolution.kind === "ambiguous_module" ? "ambiguous_module" : "module_not_in_read_set");
        continue;
      }
      const sourceModuleFile = resolution.file;
      const sourceReadRef = `source-read:${callSiteRef}:source`;
      observations.push(Object.freeze({
        schemaVersion: "nnanything.tsjs.lexical-call-site-binding.v1",
        observationRef: `lexbind:${callSiteRef}`,
        requestRef: null,
        callerFile: file,
        callerModuleRef: `module:${file}`,
        calleeName: call.calleeName,
        calleeSpan: call.calleeSpan,
        outerSpan: call.outerSpan,
        callSiteRef,
        outerCallSiteRef,
        bindingKind: "import",
        sourceName: imported.importedName,
        targetName: imported.localName,
        moduleSpecifierRaw: imported.moduleSpecifierRaw,
        sourceModuleFile,
        sourceModuleRef: `module:${sourceModuleFile}`,
        targetModuleRef: `module:${file}`,
        importDeclarationRef: imported.importDeclarationRef,
        declarationRefs: Object.freeze([]),
        evidenceRefs: Object.freeze([
          callSiteRef,
          imported.importDeclarationRef,
          callerReceipt.receiptId,
          sourceReadRef,
        ]),
        unresolvedReason: null,
        callerReadReceipt: callerReceipt,
        sourceModuleReadReceipt: makeLexicalReadReceipt(sourceReadRef, sourceModuleFile, indexByFile),
      }));
    }
  }
  return Object.freeze(observations);
}

function sourceHasEsmSyntax(sf: ts.SourceFile): boolean {
  for (const statement of sf.statements) {
    if (
      ts.isImportDeclaration(statement) ||
      ts.isImportEqualsDeclaration(statement) ||
      ts.isExportDeclaration(statement) ||
      ts.isExportAssignment(statement)
    ) {
      return true;
    }
    if (ts.canHaveModifiers(statement)) {
      const modifiers = ts.getModifiers(statement);
      if (modifiers !== undefined && modifiers.some(mod => mod.kind === ts.SyntaxKind.ExportKeyword)) {
        return true;
      }
    }
  }
  return false;
}

function sourceHasTopLevelCjs(sf: ts.SourceFile): boolean {
  for (const statement of sf.statements) {
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const left = statement.expression.left;
      if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
        const root = leftmostIdentifier(left);
        if (root === "module" || root === "exports") return true;
      }
    }
  }
  return false;
}

function classifyModuleSystem(relFile: string, sf: ts.SourceFile): TsJsModuleSystem {
  if (sf.isDeclarationFile) return "ambient_dts";
  if (relFile.endsWith(".mjs") || relFile.endsWith(".mts")) return "esm";
  if (relFile.endsWith(".cjs") || relFile.endsWith(".cts")) return "cjs";
  if (sourceHasEsmSyntax(sf)) return "esm";
  if (sourceHasTopLevelCjs(sf)) return "cjs";
  return "script";
}

const MODIFIER_ORDER: readonly string[] = Object.freeze([
  "export",
  "default",
  "declare",
  "async",
  "abstract",
  "static",
  "readonly",
  "override",
  "const",
  "let",
  "var",
]);

function modifierSet(node: ts.Node): Set<string> {
  const present = new Set<string>();
  if (!ts.canHaveModifiers(node)) return present;
  for (const modifier of ts.getModifiers(node) ?? []) {
    switch (modifier.kind) {
      case ts.SyntaxKind.ExportKeyword:
        present.add("export");
        break;
      case ts.SyntaxKind.DefaultKeyword:
        present.add("default");
        break;
      case ts.SyntaxKind.DeclareKeyword:
        present.add("declare");
        break;
      case ts.SyntaxKind.AsyncKeyword:
        present.add("async");
        break;
      case ts.SyntaxKind.AbstractKeyword:
        present.add("abstract");
        break;
      case ts.SyntaxKind.StaticKeyword:
        present.add("static");
        break;
      case ts.SyntaxKind.ReadonlyKeyword:
        present.add("readonly");
        break;
      case ts.SyntaxKind.OverrideKeyword:
        present.add("override");
        break;
      case ts.SyntaxKind.ConstKeyword:
        present.add("const");
        break;
      default:
        break;
    }
  }
  return present;
}

function orderedModifiers(node: ts.Node, kindToken: string | null = null): readonly string[] {
  const present = modifierSet(node);
  if (kindToken !== null) present.add(kindToken);
  const out = MODIFIER_ORDER.filter(token => present.has(token));
  if (ts.isGetAccessorDeclaration(node)) out.push("get");
  if (ts.isSetAccessorDeclaration(node)) out.push("set");
  return out;
}

function accessibilityOf(node: ts.Node): TsJsVisibility {
  const flags = ts.canHaveModifiers(node) ? ts.getCombinedModifierFlags(node as ts.Declaration) : ts.ModifierFlags.None;
  if ((flags & ts.ModifierFlags.Private) !== 0) return "private";
  if ((flags & ts.ModifierFlags.Protected) !== 0) return "protected";
  if ((flags & ts.ModifierFlags.Public) !== 0) return "public";
  const name = ts.isPropertyDeclaration(node) || ts.isMethodDeclaration(node) || isAccessorNode(node)
    ? node.name
    : undefined;
  if (name !== undefined && ts.isPrivateIdentifier(name)) return "private";
  return "public";
}

function declarationVisibility(node: ts.Node): TsJsVisibility {
  return modifierSet(node).has("export") ? "exported" : "module_private";
}

function isAccessorNode(node: ts.Node): node is ts.GetAccessorDeclaration | ts.SetAccessorDeclaration {
  return ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
}

function staticMemberName(name: ts.Node): string | null {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    const expression = name.expression;
    if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
      return expression.text;
    }
    if (ts.isNumericLiteral(expression)) return expression.text;
  }
  return null;
}

function displayName(name: ts.Node): string {
  if (ts.isPrivateIdentifier(name)) return name.text;
  return staticMemberName(name) ?? "<computed>";
}

function hasDefaultModifier(node: ts.Node): boolean {
  return modifierSet(node).has("default");
}

// ---------------------------------------------------------------------------
// The extractor.
// ---------------------------------------------------------------------------

type EmitFn = (record: SymbolDraft) => void;
type BoundaryFn = (boundary: TsJsDynamicMemberBoundary) => void;

type CjsTarget = Readonly<{
  root: "module" | "exports";
  target: string | null;
  nameNode: ts.Node | null;
  wholeNode: ts.Node;
  dynamicExpression: ts.Expression | null;
}>;

function extractSourceFileSymbols(
  sf: ts.SourceFile,
  relFile: string,
  sourceText: string,
  lineStarts: readonly number[],
  scriptKind: ts.ScriptKind,
  anchorOffset: number | null = null,
  declarationName?: string,
  referenceCensus = false,
): ExtractedFile {
  const spanOf = makeSpanFn(sourceText, lineStarts);
  const moduleSystem = classifyModuleSystem(relFile, sf);
  const symbols: SymbolDraft[] = [];
  const callGraphEntryDeclarations: SymbolDraft[] = [];
  const topLevelFunctions = topLevelFunctionImplementations(sf);
  const boundaries: TsJsDynamicMemberBoundary[] = [];
  const consumed = new Set<ts.Node>();
  const emit: EmitFn = record => {
    symbols.push(record);
  };
  const addBoundary: BoundaryFn = boundary => {
    boundaries.push(boundary);
  };

  const stack: Work[] = [];
  const pushAll = (node: ts.Node, ctx: Ctx): void => {
    const children: ts.Node[] = [];
    ts.forEachChild(node, child => {
      children.push(child);
    });
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) stack.push({ node: child, ctx });
    }
  };

  interface DraftInput {
    ctx: Ctx;
    name: string;
    kind: TsJsSymbolKind;
    declSpan: TsJsSpan;
    nameSpan: TsJsSpan | null;
    nameSpanSource: TsJsNameSpanSource;
    modifiers: readonly string[];
    visibility: TsJsVisibility;
    declaredIn: TsJsDeclaredIn;
    ownerType: string | null;
    ownerKind: TsJsOwnerKind;
    labels: readonly string[];
  }

  const draft = (input: DraftInput): SymbolDraft =>
    Object.freeze({
      name: input.name,
      kind: input.kind,
      file: relFile,
      declSpan: input.declSpan,
      nameSpan: input.nameSpan,
      nameSpanSource: input.nameSpanSource,
      lexicalScope: Object.freeze(input.labels.slice()),
      ownerType: input.ownerType,
      ownerKind: input.ownerKind,
      modifiers: Object.freeze(input.modifiers.slice()),
      visibility: input.visibility,
      moduleSystem,
      declaredIn: input.declaredIn,
    });

  const spanOfNode = (node: ts.Node): TsJsSpan => spanOf(node.getStart(sf, false), node.getEnd());

  // --- scope entry helpers -------------------------------------------------

  const functionLabel = (node: ts.Node): string => {
    if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) {
      return `fn:${staticMemberName(node.name) ?? "computed"}`;
    }
    if (ts.isConstructorDeclaration(node)) return "fn:constructor";
    if (isAccessorNode(node)) return `fn:${staticMemberName(node.name) ?? "accessor"}`;
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name !== undefined) {
      return `fn:${node.name.text}`;
    }
    return "fn:anonymous";
  };

  const functionCtx = (node: ts.Node, ctx: Ctx): Ctx => ({
    scopes: [...ctx.scopes, createScopeFrame(node)],
    labels: [...ctx.labels, functionLabel(node)],
    ownerType: ctx.ownerType,
    ownerKind: ctx.ownerKind,
    container: "local_scope",
  });

  const classCtx = (node: ts.ClassDeclaration | ts.ClassExpression, ctx: Ctx): Ctx => {
    const name = node.name !== undefined && ts.isIdentifier(node.name) ? node.name.text : null;
    return {
      scopes: [...ctx.scopes, createScopeFrame(node)],
      labels: [...ctx.labels, `class:${name ?? "anonymous"}`],
      ownerType: name ?? ctx.ownerType,
      ownerKind: "class",
      container: "class_body",
    };
  };

  const memberCtx = (ctx: Ctx, ownerType: string, ownerKind: TsJsOwnerKind, label: string, container: TsJsDeclaredIn): Ctx => ({
    scopes: ctx.scopes,
    labels: [...ctx.labels, label],
    ownerType,
    ownerKind,
    container,
  });

  // --- CJS target resolution ----------------------------------------------

  const resolveCjsTarget = (left: ts.Expression): CjsTarget | null => {
    let base: ts.Expression;
    let name: string | null = null;
    let nameNode: ts.Node | null = null;
    let dynamicExpression: ts.Expression | null = null;

    if (ts.isPropertyAccessExpression(left)) {
      base = left.expression;
      name = left.name.text;
      nameNode = left.name;
    } else if (ts.isElementAccessExpression(left)) {
      base = left.expression;
      const argument = left.argumentExpression;
      if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
        name = argument.text;
        nameNode = argument;
      } else if (ts.isNumericLiteral(argument)) {
        name = argument.text;
        nameNode = argument;
      } else {
        dynamicExpression = argument;
      }
    } else {
      return null;
    }

    let root: "module" | "exports" | null = null;
    let baseTarget: string | null = null;
    if (ts.isIdentifier(base)) {
      if (base.text === "module" || base.text === "exports") root = base.text;
    } else if (
      ts.isPropertyAccessExpression(base) &&
      ts.isIdentifier(base.expression) &&
      base.expression.text === "module" &&
      base.name.text === "exports"
    ) {
      root = "module";
      baseTarget = "exports";
    }
    if (root === null) return null;

    if (baseTarget === null) {
      if (root === "module") {
        if (dynamicExpression !== null) {
          return { root, target: null, nameNode: null, wholeNode: left, dynamicExpression };
        }
        if (name === "exports") {
          return { root, target: null, nameNode: null, wholeNode: left, dynamicExpression: null };
        }
        return null;
      }
      return { root: "exports", target: name, nameNode, wholeNode: left, dynamicExpression };
    }
    return { root: "module", target: name, nameNode, wholeNode: left, dynamicExpression };
  };

  const boundaryFor = (
    boundaryKind: TsJsDynamicMemberBoundary["boundaryKind"],
    memberKind: TsJsDynamicMemberBoundary["memberKind"],
    expr: ts.Expression,
    declSpan: TsJsSpan,
    ctx: Ctx,
    ownerType: string | null,
  ): TsJsDynamicMemberBoundary =>
    Object.freeze({
      boundaryKind,
      memberKind,
      expressionText: sourceText.slice(expr.getStart(sf, false), expr.getEnd()),
      file: relFile,
      declSpan,
      expressionSpan: spanOfNode(expr),
      lexicalScope: Object.freeze(ctx.labels.slice()),
      ownerType,
      reason: "DYNAMIC_COMPUTED_NAME",
    });

  const memberBoundaryKind = (ctx: Ctx): TsJsDynamicMemberBoundary["boundaryKind"] => {
    if (ctx.container === "interface_body") return "interface_computed_member";
    return "class_computed_member";
  };

  // --- emitters ------------------------------------------------------------

  const emitFunctionDeclaration = (node: ts.FunctionDeclaration, ctx: Ctx): void => {
    const named = node.name !== undefined && ts.isIdentifier(node.name);
    const isDefault = hasDefaultModifier(node);
    if (!named && !isDefault) return;
    const name = named && node.name !== undefined ? node.name.text : "default";
    const nameSpan = named && node.name !== undefined
      ? spanOfNode(node.name)
      : scanDefaultKeywordSpan(node);
    const declaration = draft({
      ctx,
      name,
      kind: "function",
      declSpan: spanOfNode(node),
      nameSpan,
      nameSpanSource: named ? "identifier" : "default_keyword",
      modifiers: orderedModifiers(node),
      visibility: declarationVisibility(node),
      declaredIn: ctx.container,
      ownerType: ctx.ownerType,
      ownerKind: ctx.ownerKind,
      labels: ctx.labels,
    });
    emit(declaration);
    if (topLevelFunctions.get(name) === node) callGraphEntryDeclarations.push(declaration);
  };

  const emitClassLike = (node: ts.ClassDeclaration | ts.ClassExpression, ctx: Ctx): void => {
    const named = node.name !== undefined && ts.isIdentifier(node.name);
    const isDefault = hasDefaultModifier(node);
    if (!named && !isDefault) return;
    const name = named && node.name !== undefined ? node.name.text : "default";
    const nameSpan = named && node.name !== undefined
      ? spanOfNode(node.name)
      : scanDefaultKeywordSpan(node);
    emit(
      draft({
        ctx,
        name,
        kind: "class",
        declSpan: spanOfNode(node),
        nameSpan,
        nameSpanSource: named ? "identifier" : "default_keyword",
        modifiers: orderedModifiers(node),
        visibility: declarationVisibility(node),
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const emitInterface = (node: ts.InterfaceDeclaration, ctx: Ctx): void => {
    emit(
      draft({
        ctx,
        name: node.name.text,
        kind: "interface",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: "identifier",
        modifiers: orderedModifiers(node),
        visibility: declarationVisibility(node),
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const emitTypeAlias = (node: ts.TypeAliasDeclaration, ctx: Ctx): void => {
    emit(
      draft({
        ctx,
        name: node.name.text,
        kind: "type_alias",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: "identifier",
        modifiers: orderedModifiers(node),
        visibility: declarationVisibility(node),
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const emitEnum = (node: ts.EnumDeclaration, ctx: Ctx): void => {
    emit(
      draft({
        ctx,
        name: node.name.text,
        kind: "enum",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: "identifier",
        modifiers: orderedModifiers(node),
        visibility: declarationVisibility(node),
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const emitEnumMember = (node: ts.EnumMember, ctx: Ctx): void => {
    const name = staticMemberName(node.name);
    if (name === null) return;
    emit(
      draft({
        ctx,
        name,
        kind: "enum_member",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: "identifier",
        modifiers: [],
        visibility: "public",
        declaredIn: "enum_body",
        ownerType: ctx.ownerType,
        ownerKind: "enum",
        labels: ctx.labels,
      }),
    );
  };

  const emitNamespace = (node: ts.ModuleDeclaration, ctx: Ctx): void => {
    const isLiteral = ts.isStringLiteral(node.name);
    const name = isLiteral ? node.name.text : node.name.text;
    emit(
      draft({
        ctx,
        name,
        kind: "namespace",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: isLiteral ? "module_literal" : "identifier",
        modifiers: orderedModifiers(node),
        visibility: declarationVisibility(node),
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const emitConstructor = (node: ts.ConstructorDeclaration, ctx: Ctx): void => {
    const start = node.getStart(sf, false);
    emit(
      draft({
        ctx,
        name: "constructor",
        kind: "constructor",
        declSpan: spanOfNode(node),
        nameSpan: spanOf(start, start + "constructor".length),
        nameSpanSource: "constructor_keyword",
        modifiers: orderedModifiers(node),
        visibility: accessibilityOf(node),
        declaredIn: "class_body",
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
    for (const parameter of node.parameters) {
      const flags = ts.getCombinedModifierFlags(parameter);
      const parameterProperty =
        (flags & (ts.ModifierFlags.Public | ts.ModifierFlags.Private | ts.ModifierFlags.Protected | ts.ModifierFlags.Readonly)) !== 0;
      if (!parameterProperty || !ts.isIdentifier(parameter.name)) continue;
      emit(
        draft({
          ctx,
          name: parameter.name.text,
          kind: "property",
          declSpan: spanOfNode(parameter),
          nameSpan: spanOfNode(parameter.name),
          nameSpanSource: "identifier",
          modifiers: orderedModifiers(parameter),
          visibility: accessibilityOf(parameter),
          declaredIn: "primary_constructor",
          ownerType: ctx.ownerType,
          ownerKind: ctx.ownerKind,
          labels: ctx.labels,
        }),
      );
    }
  };

  const emitMethodLike = (
    node: ts.MethodDeclaration | ts.MethodSignature,
    ctx: Ctx,
  ): void => {
    if (ctx.container !== "class_body" && ctx.container !== "interface_body" && ctx.container !== "commonjs_export") {
      return;
    }
    if (ts.isComputedPropertyName(node.name) && staticMemberName(node.name) === null) {
      addBoundary(boundaryFor(memberBoundaryKind(ctx), "method", node.name.expression, spanOfNode(node), ctx, ctx.ownerType));
      return;
    }
    const name = displayName(node.name);
    const computed = ts.isComputedPropertyName(node.name);
    emit(
      draft({
        ctx,
        name,
        kind: "method",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: ctx.container === "commonjs_export" ? "cjs_export_target" : computed ? "computed_literal" : "identifier",
        modifiers: orderedModifiers(node),
        visibility: ctx.container === "commonjs_export" ? "exported" : accessibilityOf(node),
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const emitAccessor = (
    node: ts.GetAccessorDeclaration | ts.SetAccessorDeclaration,
    ctx: Ctx,
  ): void => {
    if (ctx.container !== "class_body" && ctx.container !== "commonjs_export") return;
    if (ts.isComputedPropertyName(node.name) && staticMemberName(node.name) === null) {
      addBoundary(boundaryFor(memberBoundaryKind(ctx), "accessor", node.name.expression, spanOfNode(node), ctx, ctx.ownerType));
      return;
    }
    emit(
      draft({
        ctx,
        name: displayName(node.name),
        kind: "accessor",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: ctx.container === "commonjs_export" ? "cjs_export_target" : "identifier",
        modifiers: orderedModifiers(node),
        visibility: ctx.container === "commonjs_export" ? "exported" : accessibilityOf(node),
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const emitProperty = (
    node: ts.PropertyDeclaration | ts.PropertySignature,
    ctx: Ctx,
  ): void => {
    if (ctx.container !== "class_body" && ctx.container !== "interface_body" && ctx.container !== "commonjs_export") {
      return;
    }
    if (ts.isComputedPropertyName(node.name) && staticMemberName(node.name) === null) {
      addBoundary(boundaryFor(memberBoundaryKind(ctx), "property", node.name.expression, spanOfNode(node), ctx, ctx.ownerType));
      return;
    }
    emit(
      draft({
        ctx,
        name: displayName(node.name),
        kind: "property",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: ctx.container === "commonjs_export" ? "cjs_export_target" : "identifier",
        modifiers: orderedModifiers(node),
        visibility: ctx.container === "commonjs_export" ? "exported" : accessibilityOf(node),
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const emitPropertyAssignment = (node: ts.PropertyAssignment, ctx: Ctx): void => {
    if (ctx.container !== "commonjs_export") return;
    if (ts.isComputedPropertyName(node.name) && staticMemberName(node.name) === null) {
      addBoundary(boundaryFor("commonjs_computed_export", "property", node.name.expression, spanOfNode(node), ctx, ctx.ownerType));
      return;
    }
    const value = stripParensAndAssertions(node.initializer);
    let kind: TsJsSymbolKind = "variable";
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
      kind = "function";
      consumed.add(value);
    } else if (ts.isClassExpression(value)) {
      kind = "class";
      consumed.add(value);
    }
    emit(
      draft({
        ctx,
        name: displayName(node.name),
        kind,
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: "cjs_export_target",
        modifiers: [],
        visibility: "exported",
        declaredIn: "commonjs_export",
        ownerType: ctx.ownerType,
        ownerKind: "commonjs_exports",
        labels: ctx.labels,
      }),
    );
  };

  const emitShorthandAssignment = (node: ts.ShorthandPropertyAssignment, ctx: Ctx): void => {
    if (ctx.container !== "commonjs_export") return;
    emit(
      draft({
        ctx,
        name: node.name.text,
        kind: "variable",
        declSpan: spanOfNode(node),
        nameSpan: spanOfNode(node.name),
        nameSpanSource: "cjs_export_target",
        modifiers: [],
        visibility: "exported",
        declaredIn: "commonjs_export",
        ownerType: ctx.ownerType,
        ownerKind: "commonjs_exports",
        labels: ctx.labels,
      }),
    );
  };

  const emitVariableStatement = (node: ts.VariableStatement, ctx: Ctx): void => {
    if (ctx.container !== "file" && ctx.container !== "namespace_body") return;
    const list = node.declarationList;
    const kindToken = (list.flags & ts.NodeFlags.Const) !== 0
      ? "const"
      : (list.flags & ts.NodeFlags.Let) !== 0
        ? "let"
        : "var";
    const modifiers = orderedModifiers(node, kindToken);
    const visibility = declarationVisibility(node);
    for (const declaration of list.declarations) {
      if (ts.isIdentifier(declaration.name)) {
        const initializer = declaration.initializer !== undefined
          ? stripParensAndAssertions(declaration.initializer)
          : null;
        let kind: TsJsSymbolKind = "variable";
        if (initializer !== null && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) {
          kind = "function";
          consumed.add(initializer);
        } else if (initializer !== null && ts.isClassExpression(initializer)) {
          kind = "class";
          consumed.add(initializer);
        }
        emit(
          draft({
            ctx,
            name: declaration.name.text,
            kind,
            declSpan: spanOfNode(declaration),
            nameSpan: spanOfNode(declaration.name),
            nameSpanSource: "identifier",
            modifiers,
            visibility,
            declaredIn: ctx.container,
            ownerType: ctx.ownerType,
            ownerKind: ctx.ownerKind,
            labels: ctx.labels,
          }),
        );
      } else {
        const leaves: { name: ts.Identifier; owner: ts.Node }[] = [];
        collectBindingLeaves(declaration.name, declaration, leaves);
        for (const leaf of leaves) {
          emit(
            draft({
              ctx,
              name: leaf.name.text,
              kind: "variable",
              declSpan: spanOfNode(leaf.owner),
              nameSpan: spanOfNode(leaf.name),
              nameSpanSource: "identifier",
              modifiers,
              visibility,
              declaredIn: ctx.container,
              ownerType: ctx.ownerType,
              ownerKind: ctx.ownerKind,
              labels: ctx.labels,
            }),
          );
        }
      }
    }
  };

  const scanDefaultKeywordSpan = (node: ts.Node): TsJsSpan | null => {
    const start = node.getStart(sf, false);
    const end = node.getEnd();
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, languageVariantFor(scriptKind), sourceText);
    scanner.setTextPos(start);
    for (let guard = 0; guard < 16; guard += 1) {
      const token = scanner.scan();
      if (token === ts.SyntaxKind.EndOfFileToken) return null;
      const tokenStart = scanner.getTokenStart();
      if (tokenStart >= end) return null;
      if (token === ts.SyntaxKind.DefaultKeyword) return spanOf(tokenStart, scanner.getTokenEnd());
    }
    return null;
  };

  const emitExportAssignment = (node: ts.ExportAssignment, ctx: Ctx): void => {
    const value = stripParensAndAssertions(node.expression);
    let kind: TsJsSymbolKind = "variable";
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
      kind = "function";
      consumed.add(value);
    } else if (ts.isClassExpression(value)) {
      kind = "class";
      consumed.add(value);
    }
    emit(
      draft({
        ctx,
        name: "default",
        kind,
        declSpan: spanOfNode(node),
        nameSpan: scanDefaultKeywordSpan(node),
        nameSpanSource: "default_keyword",
        modifiers: ["export", "default"],
        visibility: "exported",
        declaredIn: ctx.container,
        ownerType: ctx.ownerType,
        ownerKind: ctx.ownerKind,
        labels: ctx.labels,
      }),
    );
  };

  const handleCjsAssignment = (node: ts.BinaryExpression, ctx: Ctx): boolean => {
    if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false;
    const target = resolveCjsTarget(node.left);
    if (target === null) return false;
    if (!isUnshadowedCjsRoot(target.root, ctx.scopes)) return false;

    const ownerType = target.root === "module" ? "module.exports" : "exports";
    const declSpan = spanOfNode(node);
    const cjsCtx: Ctx = {
      scopes: ctx.scopes,
      labels: ctx.labels,
      ownerType,
      ownerKind: "commonjs_exports",
      container: "commonjs_export",
    };

    if (target.dynamicExpression !== null) {
      addBoundary(
        boundaryFor("commonjs_computed_export", "export_assignment", target.dynamicExpression, declSpan, ctx, ownerType),
      );
      pushAll(node.left, ctx);
      pushAll(node.right, ctx);
      return true;
    }

    const rhs = stripParensAndAssertions(node.right);
    if (target.target === null && ts.isObjectLiteralExpression(rhs)) {
      pushAll(node.left, ctx);
      pushAll(rhs, cjsCtx);
      return true;
    }

    let kind: TsJsSymbolKind = "variable";
    if (ts.isArrowFunction(rhs) || ts.isFunctionExpression(rhs)) {
      kind = "function";
      consumed.add(rhs);
    } else if (ts.isClassExpression(rhs)) {
      kind = "class";
      consumed.add(rhs);
    }
    const name = target.target ?? "module.exports";
    const nameSpan = target.target === null
      ? spanOfNode(target.wholeNode)
      : target.nameNode !== null
        ? spanOfNode(target.nameNode)
        : spanOfNode(target.wholeNode);
    emit(
      draft({
        ctx,
        name,
        kind,
        declSpan,
        nameSpan,
        nameSpanSource: "cjs_export_target",
        modifiers: [],
        visibility: "exported",
        declaredIn: "commonjs_export",
        ownerType,
        ownerKind: "commonjs_exports",
        labels: ctx.labels,
      }),
    );
    pushAll(node.left, ctx);
    pushAll(node.right, ctx);
    return true;
  };

  // --- traversal -----------------------------------------------------------

  const rootCtx: Ctx = {
    scopes: [createScopeFrame(sf)],
    labels: [],
    ownerType: null,
    ownerKind: null,
    container: "file",
  };
  pushAll(sf, rootCtx);

  while (stack.length > 0) {
    const work = stack.pop();
    if (work === undefined) continue;
    const node = work.node;
    const ctx = work.ctx;
    const suppress = consumed.has(node);

    if (ts.isSourceFile(node)) {
      pushAll(node, { ...ctx, container: "file" });
      continue;
    }

    if (ts.isFunctionDeclaration(node)) {
      if (!suppress) emitFunctionDeclaration(node, ctx);
      pushAll(node, functionCtx(node, ctx));
      continue;
    }
    if (ts.isFunctionExpression(node) || ts.isArrowFunction(node)) {
      pushAll(node, functionCtx(node, ctx));
      continue;
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      if (!suppress) emitClassLike(node, ctx);
      pushAll(node, classCtx(node, ctx));
      continue;
    }
    if (ts.isInterfaceDeclaration(node)) {
      if (!suppress) emitInterface(node, ctx);
      const child = memberCtx(ctx, node.name.text, "interface", `interface:${node.name.text}`, "interface_body");
      pushAll(node, child);
      continue;
    }
    if (ts.isEnumDeclaration(node)) {
      if (!suppress) emitEnum(node, ctx);
      const child = memberCtx(ctx, node.name.text, "enum", `enum:${node.name.text}`, "enum_body");
      pushAll(node, child);
      continue;
    }
    if (ts.isTypeAliasDeclaration(node)) {
      if (!suppress) emitTypeAlias(node, ctx);
      pushAll(node, ctx);
      continue;
    }
    if (ts.isModuleDeclaration(node)) {
      if (!suppress) emitNamespace(node, ctx);
      const namespaceName = node.name.text;
      const child = memberCtx(ctx, namespaceName, "namespace", `namespace:${namespaceName}`, "namespace_body");
      pushAll(node, child);
      continue;
    }
    if (ts.isEnumMember(node)) {
      emitEnumMember(node, ctx);
      pushAll(node, ctx);
      continue;
    }
    if (ts.isConstructorDeclaration(node)) {
      if (!suppress) emitConstructor(node, ctx);
      pushAll(node, functionCtx(node, ctx));
      continue;
    }
    if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) {
      if (!suppress) emitMethodLike(node, ctx);
      pushAll(node, functionCtx(node, ctx));
      continue;
    }
    if (isAccessorNode(node)) {
      if (!suppress) emitAccessor(node, ctx);
      pushAll(node, functionCtx(node, ctx));
      continue;
    }
    if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
      if (!suppress) emitProperty(node, ctx);
      pushAll(node, ctx);
      continue;
    }
    if (ts.isPropertyAssignment(node)) {
      if (!suppress) emitPropertyAssignment(node, ctx);
      pushAll(node, ctx);
      continue;
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      if (!suppress) emitShorthandAssignment(node, ctx);
      pushAll(node, ctx);
      continue;
    }
    if (ts.isVariableStatement(node)) {
      emitVariableStatement(node, ctx);
      pushAll(node, ctx);
      continue;
    }
    if (ts.isExportAssignment(node)) {
      if (!suppress) emitExportAssignment(node, ctx);
      pushAll(node, ctx);
      continue;
    }
    if (ts.isBinaryExpression(node)) {
      if (!handleCjsAssignment(node, ctx)) pushAll(node, ctx);
      continue;
    }
    if (ts.isModuleBlock(node)) {
      pushAll(node, { ...ctx, scopes: [...ctx.scopes, createScopeFrame(node)], container: "namespace_body" });
      continue;
    }
    if (ts.isClassStaticBlockDeclaration(node)) {
      pushAll(node, { ...ctx, scopes: [...ctx.scopes, createScopeFrame(node)], container: "local_scope" });
      continue;
    }
    if (isScopeCreatingNode(node)) {
      pushAll(node, { ...ctx, scopes: [...ctx.scopes, createScopeFrame(node)], container: "local_scope" });
      continue;
    }

    pushAll(node, ctx);
  }

  const parseErrors: TsJsParseError[] = [];
  // `parseDiagnostics` is populated by the parser but is not part of the public
  // SourceFile typings; use the runtime field through a minimal cast.
  const parseDiagnostics = (sf as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  for (const diagnostic of parseDiagnostics) {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
    if (diagnostic.start === undefined) {
      parseErrors.push(Object.freeze({ line: 1, column: 1, message }));
      continue;
    }
    const span = spanOf(diagnostic.start, diagnostic.start);
    parseErrors.push(Object.freeze({ line: span.startLine, column: span.startCol, message }));
  }

  return Object.freeze({
    symbols: Object.freeze(symbols),
    callGraphEntryDeclarations: Object.freeze(callGraphEntryDeclarations),
    boundaries: Object.freeze(boundaries),
    parseErrors: Object.freeze(parseErrors),
    moduleSystem,
    runtimeSelectorIndex: buildRuntimeSelectorFileIndex(sf, sourceText, spanOf),
    lexicalIndex: buildLexicalFileIndex(sf, sourceText, spanOf, topLevelFunctions, anchorOffset, declarationName, referenceCensus),
  });
}

export type TsJsSymbolTableAdapterOptions = Readonly<{
  /** Optional override of the recorded compiler version label (tests). */
  compilerVersionLabel?: string;
  /** Give a position consumer the same admitted text used for lexical observation. */
  captureSource?: (file: string, text: string) => void;
  workspaceImport?: Readonly<{ callerFile: string; callSiteRef: string; specifier: string; targetFile: string }>;
}>;

type FileOutcome =
  | Readonly<{ kind: "parsed"; extracted: ExtractedFile; invocations: number; sourceBytes: number | undefined }>
  | Readonly<{ kind: "skipped"; reason: string }>
  | Readonly<{ kind: "failed"; reason: string }>;

function resolveInRepo(repoAbs: string, relFile: string): string {
  return path.resolve(repoAbs, relFile);
}

function isContained(baseAbs: string, targetAbs: string): boolean {
  const relative = path.relative(baseAbs, targetAbs);
  if (relative === "") return true;
  if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return false;
  return true;
}

async function checkPathBoundary(
  repoAbs: string,
  repoReal: string,
  relFile: string,
): Promise<Readonly<{ ok: true }> | Readonly<{ kind: "skipped" | "failed"; reason: string }>> {
  const parts = relFile.split("/");
  let current = repoAbs;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index] ?? "");
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      return { kind: "failed", reason: `stat_failed: ${(error as Error).message}` };
    }
    if (stats.isSymbolicLink()) return { kind: "skipped", reason: "SYMLINK_PATH_COMPONENT" };
    if (index < parts.length - 1) {
      if (!stats.isDirectory()) return { kind: "failed", reason: "not_a_directory" };
      continue;
    }
    if (!stats.isFile()) return { kind: "failed", reason: "not_a_regular_file" };
  }
  let resolvedFile: string;
  try {
    resolvedFile = await realpath(current);
  } catch (error) {
    return { kind: "failed", reason: `realpath_failed: ${(error as Error).message}` };
  }
  if (!isContained(repoReal, resolvedFile)) return { kind: "skipped", reason: "PATH_ESCAPES_REPO_ROOT" };
  return { ok: true };
}

async function processOneFile(
  repoAbs: string, relFile: string, receiveSource?: (text: string) => void,
  evidence?: { position?: { line: number; column: number }; declarationName?: string; maxBytes?: number; referenceCensus?: boolean },
  confined = false,
): Promise<FileOutcome> {
  const absFile = resolveInRepo(repoAbs, relFile);
  if (!isContained(repoAbs, absFile)) return { kind: "failed", reason: "path_escape" };
  let repoReal: string;
  try {
    repoReal = await realpath(repoAbs);
  } catch (error) {
    return { kind: "failed", reason: `repo_realpath_failed: ${(error as Error).message}` };
  }
  const boundary = await checkPathBoundary(repoAbs, repoReal, relFile);
  if (!("ok" in boundary)) {
    return boundary.kind === "skipped"
      ? { kind: "skipped", reason: boundary.reason }
      : { kind: "failed", reason: boundary.reason };
  }

  let sourceText: string;
  let sourceBytes: number | undefined;
  try {
    if (confined) {
      const bytes = readConfinedSource(repoReal, relFile);
      sourceText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      sourceBytes = bytes.length;
    } else if (evidence === undefined) {
      sourceText = await readFile(absFile, "utf8");
    } else {
      const bytes = evidence.maxBytes === undefined ? await readFile(absFile)
        : await readSourceWithinLimit(absFile, evidence.maxBytes);
      if (bytes === null) return { kind: "failed", reason: "source_byte_limit_reached" };
      sourceText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      sourceBytes = bytes.length;
    }
  } catch (error) {
    return { kind: "failed", reason: `read_failed: ${(error as Error).message}` };
  }
  receiveSource?.(sourceText);

  const scriptKind = scriptKindFor(relFile);
  const lineStarts = computeLineStarts(sourceText);
  const sourceFile = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, false, scriptKind);
  const offset = evidence?.position ? editorOffset(sourceText, evidence.position) : null;
  const extracted = extractSourceFileSymbols(sourceFile, relFile, sourceText, lineStarts, scriptKind, offset,
    evidence?.declarationName, evidence?.referenceCensus);
  return { kind: "parsed", extracted, invocations: 1, sourceBytes };
}

/** Read a single admitted file and expose local lexical observations for a candidate group. */
export async function observeTsJsSymbolEvidenceFile(input: {
  repo: string; scope: readonly string[]; file: string; position?: { line: number; column: number };
  receiveSource?: (text: string) => void;
  declarationName?: string;
  referenceCensus?: boolean;
  maxBytes?: number;
}) {
  const validation = validateTsJsSymbolRequest({ repo: input.repo, scope: input.scope, files: [input.file],
    language: isTypeScriptSourceName(input.file) ? "typescript" : "javascript" });
  if (!validation.ok) return { status: "rejected" as const, reason: validation.error.reasonCode };
  const outcome = await processOneFile(input.repo, validation.request.files[0]!, input.receiveSource, input);
  if (outcome.kind !== "parsed") return { status: "unavailable" as const, reason: outcome.reason };
  const { symbols, lexicalIndex, parseErrors } = outcome.extracted;
  return { status: "observed" as const, symbols, lexicalIndex, parseErrors, sourceBytes: outcome.sourceBytes };
}

export function observeTsJsReferencesInRetainedSource(file: string, text: string, name: string) {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, scriptKindFor(file));
  const span = makeSpanFn(text, computeLineStarts(text));
  return collectLexicalObservations(ast, span, topLevelFunctionImplementations(ast), null, name, true).namedReferenceTokens ?? [];
}

export interface TsJsLocalCallObservation {
  readonly callSiteRef: string;
  readonly calleeName: string;
  readonly declarationRef: string;
  readonly lexicalRef: string;
  readonly callerSpan: TsJsSpan;
  readonly callSpan: TsJsSpan;
  readonly declarationSpan: TsJsSpan;
  readonly nameSpan: TsJsSpan;
}

/** Bind a structural editor position to one observed top-level caller and call. */
export async function observeTsJsCallGraphAnchor(input: {
  repo: string; scope: readonly string[]; file: string; position: { line: number; column: number };
}) {
  const validation = validateTsJsSymbolRequest({ repo: input.repo, scope: input.scope, files: [input.file],
    language: isTypeScriptSourceName(input.file) ? "typescript" : "javascript" });
  if (!validation.ok) return { status: "rejected" as const, reason: validation.error.reasonCode };
  let text = "";
  const outcome = await processOneFile(input.repo, validation.request.files[0]!, source => { text = source; }, {});
  if (outcome.kind !== "parsed") return { status: "rejected" as const, reason: outcome.reason };
  const receipt = { file: input.file, bytes: outcome.sourceBytes };
  if (outcome.extracted.parseErrors.length > 0) return { status: "rejected" as const, reason: "ANCHOR_PARSE_ERROR", receipt };
  const editorAnchor = editorOffset(text, input.position);
  if (editorAnchor === null) return { status: "rejected" as const, reason: "CALL_ANCHOR_NOT_OBSERVED", receipt };
  const offset = editorAnchor;
  const sourceFile = ts.createSourceFile(input.file, text, ts.ScriptTarget.Latest, false, scriptKindFor(input.file));
  let startsAtAnchor = 0;
  function countStarts(node: ts.Node): void {
    if (startsAtAnchor > 1 || node.pos > offset || node.end <= offset) return;
    if (ts.isCallExpression(node) && node.getStart(sourceFile) === offset) startsAtAnchor += 1;
    ts.forEachChild(node, countStarts);
  }
  countStarts(sourceFile);
  if (startsAtAnchor > 1) return { status: "rejected" as const, reason: "CALL_ANCHOR_AMBIGUOUS", receipt };
  const spanAtOffset = makeSpanFn(text, computeLineStarts(text))(offset, offset);
  const position = { line: spanAtOffset.startLine, column: spanAtOffset.startCol };
  const atPosition = (span: TsJsSpan) => span.startLine === position.line && span.startCol === position.column;
  const calls = outcome.extracted.lexicalIndex.calls.filter(call => atPosition(call.calleeSpan));
  if (calls.length > 1) {
    return { status: "rejected" as const, reason: "CALL_ANCHOR_AMBIGUOUS", receipt };
  }
  const call = calls[0];
  if (startsAtAnchor !== 1 || !call?.topLevelCallerRef) {
    return { status: "rejected" as const, reason: "CALL_ANCHOR_NOT_OBSERVED", receipt };
  }
  return { status: "observed" as const, declarationRef: call.topLevelCallerRef,
    callSiteRef: runtimeRef("call", input.file, call.calleeSpan), text, receipt };
}

/** Verify an explicit caller and call-site pair without supplying candidates to the model. */
export async function observeTsJsCallGraphCoverage(input: {
  repo: string; scope: readonly string[]; file: string; declarationRef: string;
  confined?: boolean;
}) {
  let text = "";
  const validation = validateTsJsSymbolRequest({ repo: input.repo, scope: input.scope,
    language: /\.[cm]?tsx?$/.test(input.file) ? "typescript" : "javascript", files: [input.file] });
  if (!validation.ok) throw new TypeError("call graph source receipt: invalid source request");
  const result = await processOneFile(path.resolve(input.repo), input.file, value => { text = value; },
    undefined, input.confined === true);
  if (result.kind !== "parsed") throw new TypeError(`call graph source receipt: ${result.reason}`);
  if (result.extracted.parseErrors.length > 0) {
    throw new TypeError("call graph source receipt: parse failed");
  }
  const declaration = result.extracted.callGraphEntryDeclarations.find(item =>
    input.declarationRef === `decl:${item.file}#top:${item.name}`);
  if (!declaration) throw new TypeError("call graph caller declaration is not observed");
  const sf = ts.createSourceFile(input.file, text, ts.ScriptTarget.Latest, false, scriptKindFor(input.file));
  const fn = sf.statements.find(node => ts.isFunctionDeclaration(node)
    && node.name?.text === declaration.name && node.body !== undefined);
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body) throw new TypeError("call graph source receipt: missing body");
  const calls: string[] = [];
  const unsupported: string[] = [];
  const namedImports: { callSiteRef: string; importedName: string; moduleSpecifier: string }[] = [];
  const localCalls: TsJsLocalCallObservation[] = [];
  const topLevelFunctions = topLevelFunctionImplementations(sf);
  const stack: ts.Node[] = [fn.body];
  const lines = computeLineStarts(text);
  const span = makeSpanFn(text, lines);
  for (const param of fn.parameters) {
    if (param.initializer || ts.isObjectBindingPattern(param.name) || ts.isArrayBindingPattern(param.name)) {
      unsupported.push(runtimeRef("unsupported", input.file, span(param.getStart(sf), param.getEnd())));
    }
  }
  while (stack.length) {
    const node = stack.pop()!;
    if (ts.isClassLike(node)) {
      unsupported.push(runtimeRef("unsupported", input.file, span(node.getStart(sf), node.getEnd())));
      continue;
    }
    if (node !== fn.body && ts.isFunctionLike(node)) {
      // A computed method or accessor name is evaluated in its enclosing
      // expression. Its body belongs to a separate callable.
      const name = "name" in node ? node.name : undefined;
      if (name && ts.isComputedPropertyName(name)) stack.push(name.expression);
      continue;
    }
    if (ts.isCallExpression(node)) {
      const callSpan = span(node.getStart(sf), node.getEnd());
      const ref = runtimeRef("call", input.file, callSpan);
      const observed = result.extracted.lexicalIndex.calls.find(call => call.topLevelCallerRef === input.declarationRef
        && runtimeRef("call", input.file, call.calleeSpan) === ref);
      calls.push(ref);
      if (!observed) unsupported.push(ref);
      if (observed?.nearestScopeDeclarations.length === 0) {
        const imports = result.extracted.lexicalIndex.imports.filter(item => item.localName === observed.calleeName);
        if (imports.length === 1) {
          namedImports.push({ callSiteRef: ref, importedName: imports[0]!.importedName,
            moduleSpecifier: imports[0]!.moduleSpecifierRaw });
        }
      } else if (observed?.nearestScopeDeclarations.length === 1 && !node.questionDotToken && ts.isIdentifier(node.expression)) {
        const nearest = observed.nearestScopeDeclarations[0]!;
        const target = topLevelFunctions.get(observed.calleeName);
        if (target?.name !== undefined) {
          const declarationSpan = span(target.getStart(sf), target.end);
          if (nearest.kind === "function" && spanKey(nearest.span) === spanKey(declarationSpan)) {
            localCalls.push({ callSiteRef: ref, calleeName: observed.calleeName,
              declarationRef: `decl:${input.file}#top:${observed.calleeName}`, lexicalRef: nearest.ref,
              callerSpan: declaration.declSpan, callSpan, declarationSpan, nameSpan: span(target.name.getStart(sf), target.name.end) });
          }
        }
      }
    } else if (ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
      unsupported.push(runtimeRef("unsupported", input.file, span(node.getStart(sf), node.getEnd())));
    }
    stack.push(...childNodesOf(node));
  }
  return { file: input.file, declarationRef: input.declarationRef, declaration, text,
    bodySpan: [fn.body.getStart(sf), fn.body.getEnd()], callSiteRefs: calls.sort(), unsupported, namedImports, localCalls };
}

/** Enumerate the authorized source file or directory without following symbolic links. */
export async function observeTsJsCallGraphScope(repo: string, scope: string): Promise<readonly string[]> {
  return (await enumerateTsJsSourceScope(repo, scope)).files;
}

export async function enumerateTsJsSourceScope(repo: string, scope: string, maxEntries = Infinity) {
  const root = path.resolve(repo);
  const directory = path.resolve(root, scope);
  if (!isContained(root, directory)) throw new TypeError("SOURCE_OUTSIDE_SCOPE");
  const relativeDirectory = path.relative(root, directory);
  let current = root;
  for (const part of relativeDirectory.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new TypeError("SOURCE_OUTSIDE_SCOPE: symbolic scope");
  }
  const scopeType = await lstat(directory);
  if (scopeType.isFile()) {
    if (!/\.[cm]?[jt]sx?$/.test(relativeDirectory)) throw new TypeError("source scope must be a TS/JS file or directory");
    return { files: [relativeDirectory.split(path.sep).join("/")], complete: true, kind: "file" as const, entriesVisited: 1 };
  }
  if (maxEntries === 0 && scopeType.isDirectory()) {
    return { files: [], complete: false, kind: "directory" as const, entriesVisited: 0 };
  }
  const pending = [directory];
  const files: string[] = [];
  let entriesVisited = 0;
  while (pending.length) {
    const dir = pending.pop()!;
    const children = maxEntries === Infinity ? await readdir(dir, { withFileTypes: true }) : await opendir(dir);
    for await (const item of children) {
      if (entriesVisited === maxEntries) return { files: files.sort(), complete: false, kind: "directory" as const, entriesVisited };
      entriesVisited++;
      if (item.isSymbolicLink()) throw new TypeError("call graph scope contains an unobserved symbolic link");
      const file = path.join(dir, item.name);
      if (item.isDirectory()) pending.push(file);
      else if (item.isFile() && /\.[cm]?[jt]sx?$/.test(item.name)) files.push(path.relative(root, file).split(path.sep).join("/"));
    }
  }
  return { files: files.sort(), complete: true, kind: "directory" as const, entriesVisited };
}

export async function verifyTsJsAnchoredCallOwner(
  rawRequest: TsJsSymbolTableRequest, callerFile: string, callSiteRef: string, callerDeclarationRef: string,
): Promise<boolean> {
  const { repo, language, scope } = rawRequest;
  const validation = validateTsJsSymbolRequest({ repo, language, scope, files: [callerFile] });
  if (!validation.ok) return false;
  const result = await processOneFile(path.resolve(validation.request.repo), callerFile);
  if (result.kind !== "parsed" || result.extracted.parseErrors.length > 0) return false;
  const calls = result.extracted.lexicalIndex.calls.filter(call => runtimeRef("call", callerFile, call.calleeSpan) === callSiteRef);
  return calls.length === 1 && calls[0]?.topLevelCallerRef === callerDeclarationRef;
}

/** Read the declared graph entry and return its unique runtime implementation. */
export async function observeTsJsCallGraphEntry(
  input: Pick<TsJsSymbolTableRequest, "repo" | "language" | "scope"> & {
    file: string; declarationRef: string; expectedText?: string;
  },
) {
  const { repo, language, scope, file, declarationRef } = input;
  const validation = validateTsJsSymbolRequest({ repo, language, scope, files: [file] });
  if (!validation.ok) {
    return { status: "incomplete" as const, reason: validation.error.reasonCode, file, declarationRef };
  }
  const prefix = `decl:${validation.request.files[0]}#top:`;
  const declarationName = declarationRef.startsWith(prefix) ? declarationRef.slice(prefix.length) : null;
  const result = await processOneFile(path.resolve(validation.request.repo), validation.request.files[0]!,
    input.expectedText === undefined ? undefined : text => {
      if (text !== input.expectedText) {
        throw Object.assign(new Error("call graph entry source changed after anchoring"), { code: "SOURCE_OBSERVATION_CHANGED" });
      }
    }, declarationName === null ? {} : { declarationName });
  if (result.kind !== "parsed") {
    return { status: "incomplete" as const, reason: "MODEL_CALL_ENTRY_READ_UNAVAILABLE", file, declarationRef, detail: result.reason };
  }
  const receipt = { file, bytes: result.sourceBytes };
  if (result.extracted.parseErrors.length > 0) {
    return { status: "incomplete" as const, reason: "MODEL_CALL_ENTRY_PARSE_ERROR", declarationRef, receipt,
      parseErrors: result.extracted.parseErrors };
  }
  const declaration = result.extracted.callGraphEntryDeclarations.find(symbol => symbol.name === declarationName);
  if (declaration === undefined) {
    const declarations = result.extracted.lexicalIndex.namedDeclarations?.map(({ kind, span, nameSpan }) =>
      ({ kind, declSpan: span, nameSpan })) ?? [];
    return { status: "incomplete" as const,
      reason: declarations.length === 0 ? "MODEL_CALL_ENTRY_UNOBSERVED" : "MODEL_CALL_ENTRY_UNSUPPORTED",
      declarationRef, receipt, declarations };
  }
  return Object.freeze({
    status: "observed" as const,
    declaration: Object.freeze({ ...declaration,
      symbolId: symbolIdFor(declaration.file, declaration.name, declaration.declSpan),
      parseStatus: "complete" as const }),
  });
}

type RuntimeFileStatus = "ok" | "failed" | "skipped" | "parse_error";

type RuntimeResolvedFile =
  | Readonly<{ kind: "ok"; index: RuntimeSelectorFileIndex }>
  | Readonly<{
      kind: "module_not_in_read_set" | "read_failed" | "parse_error" | "ambiguous_selector_chain";
      refs: readonly string[];
    }>;

function runtimeRelativeImportCandidates(importer: string, moduleSpecifier: string): readonly string[] {
  if (!moduleSpecifier.startsWith(".")) return Object.freeze([]);
  const withoutExtension = path.posix.normalize(
    path.posix.join(path.posix.dirname(importer), moduleSpecifier),
  );
  const extension = path.posix.extname(withoutExtension);
  const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
  const candidates: string[] = [];
  if (extension.length > 0) {
    candidates.push(withoutExtension);
    const base = withoutExtension.slice(0, -extension.length);
    for (const candidateExtension of extensions) candidates.push(`${base}${candidateExtension}`);
  } else {
    for (const candidateExtension of extensions) candidates.push(`${withoutExtension}${candidateExtension}`);
    for (const candidateExtension of extensions) {
      candidates.push(path.posix.join(withoutExtension, `index${candidateExtension}`));
    }
  }
  return Object.freeze([...new Set(candidates)]);
}

function resolveRuntimeImport(
  importer: string,
  moduleSpecifier: string,
  statusByFile: ReadonlyMap<string, RuntimeFileStatus>,
  indexByFile: ReadonlyMap<string, RuntimeSelectorFileIndex>,
  evidenceRefs: readonly string[],
): RuntimeResolvedFile {
  const candidates = runtimeRelativeImportCandidates(importer, moduleSpecifier);
  if (candidates.length === 0) {
    return { kind: "module_not_in_read_set", refs: evidenceRefs };
  }
  const requested = candidates.filter(candidate => statusByFile.has(candidate));
  if (requested.length === 0) {
    return { kind: "module_not_in_read_set", refs: evidenceRefs };
  }
  if (requested.length > 1) {
    return { kind: "ambiguous_selector_chain", refs: evidenceRefs };
  }
  const file = requested[0];
  if (file === undefined) return { kind: "module_not_in_read_set", refs: evidenceRefs };
  const status = statusByFile.get(file);
  if (status === "failed" || status === "skipped") return { kind: "read_failed", refs: evidenceRefs };
  if (status === "parse_error") return { kind: "parse_error", refs: evidenceRefs };
  const index = indexByFile.get(file);
  return index === undefined
    ? { kind: "read_failed", refs: evidenceRefs }
    : { kind: "ok", index };
}

function runtimeGap(
  callSiteRef: string | null,
  reason: TsJsRuntimeSelectorGap["reason"],
  evidenceRefs: readonly string[],
): TsJsRuntimeSelectorGap {
  return Object.freeze({
    gapRef: `gap:${reason}:${callSiteRef ?? "no-call"}`,
    callSiteRef,
    reason,
    evidenceRefs: Object.freeze([...new Set(evidenceRefs)]),
  });
}

function makeRuntimeSelectorSourceReadReceipt(
  callSiteRef: string,
  caller: RuntimeSelectorFileIndex,
  helper: RuntimeSelectorFileIndex,
  indexByFile: ReadonlyMap<string, RuntimeSelectorFileIndex>,
): TsJsRuntimeSelectorObservation["sourceReadReceipt"] {
  const sourceReadRef = `source-read:${callSiteRef}`;
  const files = caller.file === helper.file ? [caller.file] : [caller.file, helper.file];
  const modules = files
    .map(file => indexByFile.get(file))
    .filter((index): index is RuntimeSelectorFileIndex => index !== undefined)
    .map(index =>
      Object.freeze({
        file: index.file,
        textLength: index.textLength,
        lineCount: index.lineCount,
      }),
    );
  const resultRefs = files.map(file => `${sourceReadRef}:module:${file}`);
  return Object.freeze({
    receiptId: sourceReadRef,
    actionRef: `${sourceReadRef}:action`,
    action: "read_source",
    origin: "source_observation",
    outcome: "success",
    targetRef: `source:${helper.file}`,
    result: Object.freeze(resultRefs),
    evidenceRefs: Object.freeze([sourceReadRef]),
    modules: Object.freeze(modules),
  });
}

function makeRuntimeSelectorTableFact(
  sourceReadRef: string,
  table: RuntimeTableDraft,
): TsJsRuntimeSelectorRoleFact & Readonly<{ role: "selector_candidate_table" }> {
  return Object.freeze({
    factRef: `fact:${sourceReadRef}:1`,
    role: "selector_candidate_table",
    state: "known",
    value: JSON.stringify(table.members.map(member => ({
      name: member.name,
      initializerRef: member.initializerRef,
    }))),
    evidenceRefs: Object.freeze([sourceReadRef, table.ref]),
  });
}

function makeRuntimeCallableTable(table: RuntimeTableDraft): TsJsRuntimeCallableTable {
  return Object.freeze({
    tableRef: table.ref,
    members: Object.freeze(
      table.members.map(member =>
        Object.freeze({
          name: member.name,
          initializerRef: member.initializerRef,
          callableIdentity: member.callableIdentity,
        }),
      ),
    ),
  });
}

function makeRuntimeSelectorObservation(
  callSiteRef: string,
  caller: RuntimeSelectorFileIndex,
  helper: RuntimeSelectorFileIndex,
  helperFunction: RuntimeFunctionDraft,
  table: RuntimeTableDraft,
  shape: RuntimeHelperShape,
  indexByFile: ReadonlyMap<string, RuntimeSelectorFileIndex>,
): TsJsRuntimeSelectorObservation {
  const sourceReadRef = `source-read:${callSiteRef}`;
  const tableFact = makeRuntimeSelectorTableFact(sourceReadRef, table);
  const dependencyFact: TsJsRuntimeSelectorRoleFact & Readonly<{
    role: "runtime_selector_dependency";
  }> = Object.freeze({
    factRef: `fact:${sourceReadRef}:2`,
    role: "runtime_selector_dependency",
    state: "known",
    value: JSON.stringify({
      tableRef: table.ref,
      indexParameter: shape.selectorParam,
      useRef: shape.returnRef,
    }),
    evidenceRefs: Object.freeze([sourceReadRef]),
  });
  const callableTable = makeRuntimeCallableTable(table);
  return Object.freeze({
    observationRef: `observation:${callSiteRef}`,
    callSiteRef,
    sourceReadRef,
    binding: Object.freeze({
      symbolRef: helperFunction.ref,
      callSiteRef,
      role: "member",
      bindingMode: "dynamic",
      resolution: Object.freeze({
        status: "dynamic",
        reason: "dynamic_undecidable",
        evidenceRefs: Object.freeze([sourceReadRef]),
      }),
      declarationRefs: Object.freeze([]) as readonly [],
      scopeRef: null,
      evidenceRefs: Object.freeze([sourceReadRef]),
    }),
    facts: Object.freeze([tableFact, dependencyFact]),
    callableTable,
    sourceReadReceipt: makeRuntimeSelectorSourceReadReceipt(
      callSiteRef,
      caller,
      helper,
      indexByFile,
    ),
  });
}

function makeStaticSelectedSelectorObservation(
  callSiteRef: string,
  caller: RuntimeSelectorFileIndex,
  helper: RuntimeSelectorFileIndex,
  helperFunction: RuntimeFunctionDraft,
  table: RuntimeTableDraft,
  selectorLiteral: string,
  member: RuntimeTableMemberDraft,
  indexByFile: ReadonlyMap<string, RuntimeSelectorFileIndex>,
): TsJsStaticSelectedSelectorObservation | null {
  const identity = member.callableIdentity;
  if (identity === null) return null;
  const sourceReadRef = `source-read:${callSiteRef}`;
  const tableFact = makeRuntimeSelectorTableFact(sourceReadRef, table);
  const selectedFact: TsJsRuntimeSelectorRoleFact = Object.freeze({
    factRef: `fact:${sourceReadRef}:2`,
    role: "static_selected_member",
    state: "known",
    value: JSON.stringify({
      name: member.name,
      memberRef: member.initializerRef,
      declarationRef: identity.declarationRef,
      moduleRef: identity.moduleRef,
    }),
    evidenceRefs: Object.freeze([sourceReadRef]),
  });
  return Object.freeze({
    observationRef: `observation:${callSiteRef}`,
    callSiteRef,
    sourceReadRef,
    selection: Object.freeze({
      selectionKind: "static_selected",
      selectorLiteral,
      selectedMemberName: member.name,
      selectedMemberRef: member.initializerRef,
      selectedDeclarationRef: identity.declarationRef,
      selectedModuleRef: identity.moduleRef,
    }),
    binding: Object.freeze({
      symbolRef: helperFunction.ref,
      callSiteRef,
      role: "member",
      bindingMode: "bound",
      resolution: Object.freeze({
        status: "resolved",
        declarationRef: identity.declarationRef,
        moduleRef: identity.moduleRef,
        evidenceRefs: Object.freeze([sourceReadRef]),
      }),
      declarationRefs: Object.freeze([identity.declarationRef]),
      scopeRef: null,
      evidenceRefs: Object.freeze([sourceReadRef]),
    }),
    facts: Object.freeze([tableFact, selectedFact] as const),
    callableTable: makeRuntimeCallableTable(table),
    sourceReadReceipt: makeRuntimeSelectorSourceReadReceipt(
      callSiteRef,
      caller,
      helper,
      indexByFile,
    ),
  });
}

function makeConstantComputedPropertyObservation(input: {
  readonly call: RuntimeConstantComputedCallDraft;
  readonly caller: RuntimeSelectorFileIndex;
  readonly source: RuntimeSelectorFileIndex;
  readonly table: RuntimeTableDraft;
  readonly member: RuntimeTableMemberDraft;
  readonly selector: RuntimeConstantSelectorDraft;
  readonly imported: RuntimeImportDraft;
  readonly symbol: TsJsSymbolRecord;
  readonly indexByFile: ReadonlyMap<string, RuntimeSelectorFileIndex>;
}): TsJsConstantComputedPropertyObservation {
  const {
    call,
    caller,
    source,
    table,
    member,
    selector,
    imported,
    symbol,
    indexByFile,
  } = input;
  const sourceReadRef = `source-read:${call.callSiteRef}`;
  const selectedDeclarationRef = `decl:${source.file}#top:${symbol.name}`;
  const selectedModuleRef = `module:${source.file}`;
  const evidenceRefs = Object.freeze([
    call.callSiteRef,
    selector.expressionRef,
    ...selector.operandRefs,
    table.ref,
    member.initializerRef,
    imported.ref,
    sourceReadRef,
    symbol.symbolId,
  ]);
  const tableFact = makeRuntimeSelectorTableFact(sourceReadRef, table);
  const selectedFact:
    TsJsRuntimeSelectorRoleFact & Readonly<{ role: "static_selected_member" }> =
    Object.freeze({
    factRef: `fact:${sourceReadRef}:constant-computed`,
    role: "static_selected_member",
    state: "known",
    value: JSON.stringify({
      selectorValue: selector.value,
      memberName: member.name,
      memberRef: member.initializerRef,
      importDeclarationRef: imported.ref,
      sourceModuleRef: selectedModuleRef,
      declarationRef: selectedDeclarationRef,
    }),
    evidenceRefs,
  });
  return Object.freeze({
    schemaVersion: "nnanything.tsjs.constant-computed-property-observation.v1",
    observationRef: `computed-observation:${call.callSiteRef}`,
    callSiteRef: call.callSiteRef,
    sourceReadRef,
    selection: Object.freeze({
      selectionKind: "constant_computed_property",
      selectorExpressionRef: selector.expressionRef,
      selectorExpressionKind: "string_concat",
      selectorOperandRefs: selector.operandRefs,
      selectorValue: selector.value ?? "",
      tableRef: table.ref,
      selectedMemberName: member.name,
      selectedMemberRef: member.initializerRef,
      importDeclarationRef: imported.ref,
      sourceModuleFile: source.file,
      sourceModuleRef: selectedModuleRef,
      selectedDeclarationRef,
      selectedModuleRef,
    }),
    binding: Object.freeze({
      symbolRef: table.ref,
      callSiteRef: call.callSiteRef,
      role: "member",
      bindingMode: "bound",
      resolution: Object.freeze({
        status: "resolved",
        declarationRef: selectedDeclarationRef,
        moduleRef: selectedModuleRef,
        evidenceRefs,
      }),
      declarationRefs: Object.freeze([selectedDeclarationRef]),
      scopeRef: null,
      evidenceRefs,
    }),
    facts: Object.freeze([tableFact, selectedFact] as const),
    callableTable: makeRuntimeCallableTable(table),
    sourceReadReceipt: makeRuntimeSelectorSourceReadReceipt(
      call.callSiteRef,
      caller,
      source,
      indexByFile,
    ),
  });
}

function linkConstantComputedPropertyObservations(
  requestedFiles: readonly string[],
  statusByFile: ReadonlyMap<string, RuntimeFileStatus>,
  indexByFile: ReadonlyMap<string, RuntimeSelectorFileIndex>,
  symbols: readonly TsJsSymbolRecord[],
): Readonly<{
  observations: readonly TsJsConstantComputedPropertyObservation[];
  gaps: readonly TsJsRuntimeSelectorGap[];
}> {
  const observations: TsJsConstantComputedPropertyObservation[] = [];
  const gaps: TsJsRuntimeSelectorGap[] = [];
  for (const file of requestedFiles) {
    const caller = indexByFile.get(file);
    if (caller === undefined || statusByFile.get(file) !== "ok") continue;
    for (const call of caller.constantComputedCalls) {
      const evidence = [call.callSiteRef, call.callRef];
      const selectors = caller.constantSelectors.filter(selector => selector.name === call.selectorName);
      if (selectors.length !== 1) {
        gaps.push(runtimeGap(
          call.callSiteRef,
          selectors.length === 0
            ? "constant_computed_property_missing"
            : "constant_computed_property_unsupported",
          evidence,
        ));
        continue;
      }
      const selector = selectors[0]!;
      if (selector.value === null) {
        gaps.push(runtimeGap(
          call.callSiteRef,
          "constant_computed_property_unsupported",
          [selector.ref, selector.expressionRef, ...evidence],
        ));
        continue;
      }
      const tables = caller.tables.filter(table => table.name === call.tableName);
      if (tables.length !== 1) {
        gaps.push(runtimeGap(
          call.callSiteRef,
          tables.length === 0
            ? "constant_computed_property_missing"
            : "constant_computed_property_unsupported",
          evidence,
        ));
        continue;
      }
      const table = tables[0]!;
      if (
        !table.literalKeys
        || table.members.length === 0
        || new Set(table.members.map(member => member.name)).size !== table.members.length
        || caller.mutations.some(mutation =>
          mutation.name === table.name || mutation.name === selector.name)
      ) {
        gaps.push(runtimeGap(
          call.callSiteRef,
          "constant_computed_property_unsupported",
          [table.ref, selector.ref, ...evidence],
        ));
        continue;
      }
      const members = table.members.filter(member => member.name === selector.value);
      if (members.length !== 1) {
        gaps.push(runtimeGap(
          call.callSiteRef,
          "constant_computed_property_missing",
          [table.ref, selector.ref, ...evidence],
        ));
        continue;
      }
      const member = members[0]!;
      const imports = caller.imports.filter(imported =>
        imported.localName === member.name && imported.importedName !== "default");
      if (imports.length !== 1 || imports[0]!.localName !== imports[0]!.importedName) {
        gaps.push(runtimeGap(
          call.callSiteRef,
          "constant_computed_property_unsupported",
          [member.initializerRef, ...evidence],
        ));
        continue;
      }
      const imported = imports[0]!;
      const resolved = resolveRuntimeImport(
        caller.file,
        imported.moduleSpecifier,
        statusByFile,
        indexByFile,
        [imported.ref],
      );
      if (resolved.kind !== "ok") {
        gaps.push(runtimeGap(
          call.callSiteRef,
          resolved.kind,
          [imported.ref, ...resolved.refs, ...evidence],
        ));
        continue;
      }
      const source = resolved.index;
      const sourceSymbols = symbols.filter(symbol =>
        symbol.file === source.file
        && symbol.name === imported.importedName
        && symbol.visibility === "exported"
        && symbol.declaredIn === "file"
        && symbol.lexicalScope.length === 0
        && symbol.ownerType === null
        && symbol.ownerKind === null);
      if (sourceSymbols.length !== 1 || sourceSymbols[0]!.kind !== "function") {
        gaps.push(runtimeGap(
          call.callSiteRef,
          sourceSymbols.length === 0
            ? "constant_computed_property_missing"
            : "constant_computed_property_unsupported",
          [imported.ref, ...evidence],
        ));
        continue;
      }
      observations.push(makeConstantComputedPropertyObservation({
        call,
        caller,
        source,
        table,
        member,
        selector,
        imported,
        symbol: sourceSymbols[0]!,
        indexByFile,
      }));
    }
  }
  return Object.freeze({
    observations: Object.freeze(observations),
    gaps: Object.freeze(gaps),
  });
}

function resolveRuntimeSelectorTable(
  caller: RuntimeSelectorFileIndex,
  helper: RuntimeSelectorFileIndex,
  helperFunction: RuntimeFunctionDraft,
  tableName: string,
  calleeName: string,
  callEvidence: readonly string[],
): Readonly<
  | { kind: "ok"; table: RuntimeTableDraft }
  | { kind: "gap"; reason: TsJsRuntimeSelectorGap["reason"]; evidenceRefs: readonly string[] }
> {
  const matchingTables = helper.tables.filter(table => table.name === tableName);
  if (matchingTables.length === 0) {
    return {
      kind: "gap",
      reason: "table_not_connected",
      evidenceRefs: [helperFunction.ref, ...callEvidence],
    };
  }
  if (matchingTables.length > 1) {
    return {
      kind: "gap",
      reason: "ambiguous_selector_chain",
      evidenceRefs: [helperFunction.ref, ...callEvidence],
    };
  }
  const table = matchingTables[0];
  if (
    table === undefined ||
    !table.literalKeys ||
    table.members.length < 2 ||
    !table.members.every(member => member.callable) ||
    new Set(table.members.map(member => member.name)).size !== table.members.length
  ) {
    return {
      kind: "gap",
      reason: "unsupported_selector_shape",
      evidenceRefs: [table?.ref ?? helperFunction.ref, ...callEvidence],
    };
  }
  const tableMutation = helper.mutations.find(mutation => mutation.name === table.name);
  const helperMutation =
    helper.mutations.find(mutation => mutation.name === helperFunction.name) ??
    (helper === caller
      ? undefined
      : caller.mutations.find(mutation => mutation.name === calleeName));
  if (tableMutation !== undefined || helperMutation !== undefined) {
    return {
      kind: "gap",
      reason: "unsupported_selector_shape",
      evidenceRefs: [(tableMutation ?? helperMutation)?.ref ?? table.ref, ...callEvidence],
    };
  }
  return { kind: "ok", table };
}

function linkRuntimeSelectorFacts(
  requestedFiles: readonly string[],
  statusByFile: ReadonlyMap<string, RuntimeFileStatus>,
  indexByFile: ReadonlyMap<string, RuntimeSelectorFileIndex>,
): Readonly<{
  observations: readonly TsJsRuntimeSelectorObservation[];
  staticSelectedObservations: readonly TsJsStaticSelectedSelectorObservation[];
  gaps: readonly TsJsRuntimeSelectorGap[];
}> {
  const observations: TsJsRuntimeSelectorObservation[] = [];
  const staticSelectedObservations: TsJsStaticSelectedSelectorObservation[] = [];
  const gaps: TsJsRuntimeSelectorGap[] = [];
  for (const file of requestedFiles) {
    const caller = indexByFile.get(file);
    if (caller === undefined || statusByFile.get(file) !== "ok") continue;
    for (const callerFunction of caller.functions) {
      if (callerFunction.name.length === 0) continue;
      for (const callSite of callerFunction.callSites) {
        const callEvidence = [callSite.callSiteRef, callSite.selector.ref];
        const matchingImports = caller.imports.filter(entry => entry.localName === callSite.calleeName);
        if (matchingImports.length > 1) {
          gaps.push(runtimeGap(callSite.callSiteRef, "ambiguous_selector_chain", callEvidence));
          continue;
        }

        let helperFile: RuntimeSelectorFileIndex | null = null;
        let helperFunction: RuntimeFunctionDraft | null = null;
        if (matchingImports.length === 1) {
          const imported = matchingImports[0];
          if (imported === undefined) continue;
          if (callerFunction.localBindingNames.includes(callSite.calleeName)) {
            if (callSite.selector.kind === "identifier") {
              gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", [imported.ref, ...callEvidence]));
            }
            continue;
          }
          const resolved = resolveRuntimeImport(caller.file, imported.moduleSpecifier, statusByFile, indexByFile, [imported.ref]);
          if (resolved.kind !== "ok") {
            gaps.push(runtimeGap(callSite.callSiteRef, resolved.kind, resolved.refs));
            continue;
          }
          helperFile = resolved.index;
          const candidates = helperFile.functions.filter(
            entry => entry.name === imported.importedName && entry.exported,
          );
          if (candidates.length > 1) {
            gaps.push(runtimeGap(callSite.callSiteRef, "ambiguous_selector_chain", [imported.ref, ...callEvidence]));
            continue;
          }
          helperFunction = candidates[0] ?? null;
        } else {
          if (callerFunction.localBindingNames.includes(callSite.calleeName)) {
            if (callSite.selector.kind === "identifier") {
              gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", callEvidence));
            }
            continue;
          }
          helperFile = caller;
          const candidates = helperFile.functions.filter(entry => entry.name === callSite.calleeName);
          if (candidates.length > 1) {
            gaps.push(runtimeGap(callSite.callSiteRef, "ambiguous_selector_chain", callEvidence));
            continue;
          }
          helperFunction = candidates[0] ?? null;
        }

        if (helperFile === null || helperFunction === null) {
          if (callSite.selector.kind === "identifier") {
            gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", callEvidence));
          }
          continue;
        }
        if (callSite.selector.kind === "identifier") {
          const selector = callSite.selector;
          const staticAlias = callerFunction.staticAliases.find(
            alias => alias.name === selector.name && alias.start < callSite.outerStart,
          );
          if (staticAlias !== undefined) {
            gaps.push(
              runtimeGap(callSite.callSiteRef, "static_alias_unsupported", [
                staticAlias.ref,
                ...callEvidence,
              ]),
            );
            continue;
          }
        }
        if (
          callerFunction.hasControlPath ||
          callerFunction.hasNestedFunction ||
          callerFunction.hasUnsupportedWrite
        ) {
          gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", callEvidence));
          continue;
        }
        if (helperFunction.hasControlPath || helperFunction.hasNestedFunction) {
          gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", [helperFunction.ref, ...callEvidence]));
          continue;
        }
        const shape = helperFunction.helperShape;
        if (shape === null) {
          if (callSite.selector.kind === "identifier") {
            gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", [helperFunction.ref, ...callEvidence]));
          }
          continue;
        }
        if (
          helperFunction.localBindingNames.includes(helperFunction.name) ||
          helperFunction.localBindingNames.includes(shape.tableName)
        ) {
          if (callSite.selector.kind === "identifier") {
            gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", [helperFunction.ref, ...callEvidence]));
          }
          continue;
        }
        if (callSite.selector.kind === "non_identifier") {
          gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", callEvidence));
          continue;
        }

        if (callSite.selector.kind === "string_literal") {
          const selector = callSite.selector;
          const resolvedTable = resolveRuntimeSelectorTable(
            caller,
            helperFile,
            helperFunction,
            shape.tableName,
            callSite.calleeName,
            callEvidence,
          );
          if (resolvedTable.kind === "gap") {
            gaps.push(
              runtimeGap(
                callSite.callSiteRef,
                resolvedTable.reason,
                resolvedTable.evidenceRefs,
              ),
            );
            continue;
          }
          const member = resolvedTable.table.members.find(
            entry => entry.name === selector.value,
          );
          if (member === undefined) {
            gaps.push(
              runtimeGap(callSite.callSiteRef, "static_selected_member_missing", [
                resolvedTable.table.ref,
                ...callEvidence,
              ]),
            );
            continue;
          }
          const observation = makeStaticSelectedSelectorObservation(
            callSite.callSiteRef,
            caller,
            helperFile,
            helperFunction,
            resolvedTable.table,
            callSite.selector.value,
            member,
            indexByFile,
          );
          if (observation === null) {
            gaps.push(
              runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", [
                member.initializerRef,
                ...callEvidence,
              ]),
            );
            continue;
          }
          staticSelectedObservations.push(observation);
          continue;
        }

        const selectorName = callSite.selector.name;
        const directParameter = callerFunction.parameterNames.includes(selectorName);
        const matchingAliases = callerFunction.aliases.filter(
          alias =>
            alias.name === selectorName &&
            callerFunction.parameterNames.includes(alias.initializerName) &&
            alias.start < callSite.outerStart,
        );
        if (matchingAliases.length > 1) {
          gaps.push(runtimeGap(callSite.callSiteRef, "ambiguous_selector_chain", callEvidence));
          continue;
        }
        if (!directParameter && matchingAliases.length === 0) {
          gaps.push(runtimeGap(callSite.callSiteRef, "dependency_not_parameter", callEvidence));
          continue;
        }
        const selectorBinding = directParameter
          ? selectorName
          : matchingAliases[0]?.name ?? selectorName;
        if (
          callerFunction.writes.some(
            write =>
              write.start < callSite.outerStart &&
              (write.name === selectorBinding ||
                (matchingAliases.length > 0 &&
                  write.name === matchingAliases[0]?.initializerName)),
          ) ||
          callerFunction.writes.some(
            write => write.name === callSite.calleeName && write.start < callSite.outerStart,
          )
        ) {
          gaps.push(runtimeGap(callSite.callSiteRef, "unsupported_selector_shape", callEvidence));
          continue;
        }

        const resolvedTable = resolveRuntimeSelectorTable(
          caller,
          helperFile,
          helperFunction,
          shape.tableName,
          callSite.calleeName,
          callEvidence,
        );
        if (resolvedTable.kind === "gap") {
          gaps.push(
            runtimeGap(
              callSite.callSiteRef,
              resolvedTable.reason,
              resolvedTable.evidenceRefs,
            ),
          );
          continue;
        }

        observations.push(
          makeRuntimeSelectorObservation(
            callSite.callSiteRef,
            caller,
            helperFile,
            helperFunction,
            resolvedTable.table,
            shape,
            indexByFile,
          ),
        );
      }
    }
  }
  return Object.freeze({
    observations: Object.freeze(observations),
    staticSelectedObservations: Object.freeze(staticSelectedObservations),
    gaps: Object.freeze(gaps),
  });
}

export async function runTsJsSymbolTable(
  rawRequest: unknown,
  options: TsJsSymbolTableAdapterOptions = {},
): Promise<TsJsSymbolTableOutcome> {
  const validation = validateTsJsSymbolRequest(rawRequest);
  if (!validation.ok) return validation.error;
  const request = validation.request;

  const repoAbs = path.resolve(request.repo);

  const uniqueFiles: string[] = [];
  const seenFiles = new Set<string>();
  for (const file of request.files) {
    if (!seenFiles.has(file)) {
      seenFiles.add(file);
      uniqueFiles.push(file);
    }
  }

  const symbolRecords: TsJsSymbolRecord[] = [];
  const boundaryRecords: TsJsDynamicMemberBoundary[] = [];
  const failed: { file: string; reason: string }[] = [];
  const skipped: { file: string; reason: string }[] = [];
  const parseErrorFiles: TsJsParseErrorFile[] = [];
  const runtimeSelectorStatus = new Map<string, RuntimeFileStatus>();
  const runtimeSelectorIndexes = new Map<string, RuntimeSelectorFileIndex>();
  const lexicalIndexes = new Map<string, LexicalFileIndex>();
  const partialReasons: string[] = [];
  let parsedCount = 0;
  let invocations = 0;

  for (const relFile of uniqueFiles) {
    const capture = options.captureSource;
    const outcome = await processOneFile(repoAbs, relFile, capture === undefined ? undefined : text => capture(relFile, text),
      undefined, options.workspaceImport !== undefined);
    if (outcome.kind === "failed") {
      runtimeSelectorStatus.set(relFile, "failed");
      failed.push({ file: relFile, reason: outcome.reason });
      partialReasons.push(`${relFile}: ${outcome.reason}`);
      continue;
    }
    if (outcome.kind === "skipped") {
      runtimeSelectorStatus.set(relFile, "skipped");
      skipped.push({ file: relFile, reason: outcome.reason });
      partialReasons.push(`${relFile}: ${outcome.reason}`);
      continue;
    }
    invocations += outcome.invocations;
    parsedCount += 1;
    const { extracted } = outcome;
    const parseStatus = extracted.parseErrors.length > 0 ? "partial_syntax_error" : "complete";
    runtimeSelectorStatus.set(
      relFile,
      extracted.parseErrors.length > 0 ? "parse_error" : "ok",
    );
    runtimeSelectorIndexes.set(relFile, extracted.runtimeSelectorIndex);
    lexicalIndexes.set(relFile, extracted.lexicalIndex);
    for (const record of extracted.symbols) {
      symbolRecords.push(
        Object.freeze({
          ...record,
          symbolId: symbolIdFor(record.file, record.name, record.declSpan),
          parseStatus,
        }),
      );
    }
    for (const boundary of extracted.boundaries) {
      boundaryRecords.push(boundary);
      partialReasons.push(`${relFile}: dynamic_computed_member`);
    }
    if (extracted.parseErrors.length > 0) {
      parseErrorFiles.push(Object.freeze({ file: relFile, errors: extracted.parseErrors }));
      partialReasons.push(`${relFile}: partial_syntax_error`);
    }
  }

  const partial =
    failed.length > 0 || skipped.length > 0 || parseErrorFiles.length > 0 || boundaryRecords.length > 0;

  const notes = [
    "semanticBinding=false; single-file AST only; tsconfig.json and node_modules are not read",
    "spans are 1-based with Unicode code-point columns; nameSpan is null when no reliable identifier span exists",
    "symlinks are never followed in any path component; duplicate file entries are deduplicated by repo-relative path",
  ];

  const coverage: TsJsCoverageRecord = Object.freeze({
    scopeFilesDiscovered: uniqueFiles.length,
    scopeFilesParsed: parsedCount,
    scopeFilesFailed: Object.freeze(failed),
    skipped: Object.freeze(skipped),
    parseErrorFiles: Object.freeze(parseErrorFiles),
    partial,
    partialReasons: Object.freeze([...new Set(partialReasons)]),
    truncated: false,
    parserInvocations: invocations,
    notes: Object.freeze(notes),
  });

  const parser: TsJsParserRecord = Object.freeze({
    backend: "typescript_compiler_ast",
    compilerVersion: options.compilerVersionLabel ?? ts.version,
    invocation:
      "ts.createSourceFile(relPath, sourceText, ScriptTarget.Latest, setParentNodes=false, scriptKind)",
    semanticBinding: false,
  });

  const runtimeSelector = linkRuntimeSelectorFacts(
    uniqueFiles,
    runtimeSelectorStatus,
    runtimeSelectorIndexes,
  );
  const lexicalCallSiteBindings = linkLexicalCallSiteBindings(
    [...lexicalIndexes.values()],
    new Set(lexicalIndexes.keys()),
    options.workspaceImport,
  );
  const constantComputedProperty = linkConstantComputedPropertyObservations(
    uniqueFiles,
    runtimeSelectorStatus,
    runtimeSelectorIndexes,
    symbolRecords,
  );

  return Object.freeze({
    status: "ok",
    result: projectTsJsSymbolTableResult(
      request,
      parser,
      Object.freeze(symbolRecords),
      Object.freeze(boundaryRecords),
      coverage,
      runtimeSelector.observations,
      Object.freeze([...runtimeSelector.gaps, ...constantComputedProperty.gaps]),
      runtimeSelector.staticSelectedObservations,
      lexicalCallSiteBindings,
      constantComputedProperty.observations,
    ),
  });
}

export function createTsJsSymbolTableAdapter(
  options: TsJsSymbolTableAdapterOptions = {},
): Readonly<{
  symbols: (request: unknown) => Promise<TsJsSymbolTableOutcome>;
}> {
  return Object.freeze({
    symbols: (request: unknown) => runTsJsSymbolTable(request, options),
  });
}
