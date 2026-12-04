// Real value-flow relationship projection adapter (Stage B).
//
// It consumes raw TypeScript source text and derives only the accepted
// relationshipProjection facts: write/read sites, call argument and parameter
// ordinals, branch/loop structure, and binding identity. It never reads gold,
// analyzer edges, A_g or future receipts. Final relation truth stays outside
// the student input.
import * as ts from "typescript";
import type {
  BindingResolutionCode,
  Observed,
  OrderFlowAndCoverageValue,
  Ref,
  RelationKind,
  RelationshipProjection,
  RoleAndOrdinalValue,
  StepContext,
} from "./unified-encoder.js";
import {
  UNIFIED_ENCODER_VERSION,
  UNIFIED_INPUT_SCHEMA,
  encodeUnifiedCandidateGroup,
} from "./unified-encoder.js";
import {
  DEFAULT_RELATION_STEP_ID,
  relationStepContext,
  type RelationStepEpisode,
} from "./unified-step-context-builder.js";

export const VALUE_FLOW_PROJECTION_ADAPTER_ID = "value-flow-relationship-adapter.v1" as const;
export const VALUE_FLOW_EXPERIMENT_ID = "tsjs.value-flow.reaching-def.single-ts.v1";
export const VALUE_FLOW_PARTIAL_ORDINAL_SLICE = 1 as const;

export interface ValueFlowSpan {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export type ValueFlowRawSiteKind = "write" | "read" | "call_arg" | "param" | "call";

export interface ValueFlowRawSite {
  readonly siteRef: Ref;
  readonly kind: ValueFlowRawSiteKind;
  readonly writeKind: "declaration" | "assignment" | null;
  readonly symbolName: string;
  readonly declRef: Ref | null;
  readonly calleeDeclRef: Ref | null;
  readonly ownerDeclRef: Ref | null;
  readonly executionRef: Ref;
  readonly span: ValueFlowSpan;
  readonly orderSpan: ValueFlowSpan;
  readonly scopeChain: readonly string[];
  readonly conditionalKinds: readonly string[];
  readonly insideLoop: boolean;
  readonly calleeName: string | null;
  readonly ordinalIndex: number | null;
  readonly positionalArity: number | null;
}

export interface ValueFlowControlRecord {
  readonly kind: "if" | "loop";
  readonly conditionSpan: ValueFlowSpan;
  readonly conditionParameterRef: Ref | null;
  readonly trueBranchSpan: ValueFlowSpan | null;
  readonly falseBranchSpan: ValueFlowSpan | null;
  readonly hasElse: boolean;
  readonly executionRef: Ref;
}

export interface ValueFlowUnsupportedSyntaxRecord {
  readonly kind:
    | "unary_write"
    | "nested_if"
    | "try"
    | "switch"
    | "with"
    | "external_execution"
    | "abrupt_completion"
    | "compound_assignment"
    | "nested_assignment"
    | "complex_assignment"
    | "conditional_assignment";
  readonly reason: "increment_out_of_slice" | "control_flow_out_of_slice" | "assignment_out_of_slice";
  readonly span: ValueFlowSpan;
  readonly executionRef: Ref;
  readonly abruptKind?: "return" | "throw";
  readonly touchedBindings?: readonly Ref[];
}

export interface ValueFlowRawObservation {
  readonly relPath: string;
  readonly parseError: string | null;
  readonly sites: readonly ValueFlowRawSite[];
  readonly controlRecords: readonly ValueFlowControlRecord[];
  readonly unsupportedSyntaxRecords: readonly ValueFlowUnsupportedSyntaxRecord[];
  readonly implicitEffects?: readonly { span: ValueFlowSpan; executionRef: Ref; afterInitializer?: true }[];
  readonly usesArguments?: boolean;
}

export interface ValueFlowCandidateSide {
  readonly observed: boolean;
  readonly siteRef: Ref | null;
  readonly role: "write" | "read" | "argument" | "parameter" | "unknown";
  readonly ordinalIndex: number | null;
}

export interface ValueFlowCandidateCoverage {
  readonly orderObserved: boolean;
  readonly bodyObserved: boolean;
}

export interface ValueFlowRelationshipCandidate {
  readonly candidateRef: Ref;
  readonly relationKind: RelationKind;
  readonly source: ValueFlowCandidateSide;
  readonly sink: ValueFlowCandidateSide;
  readonly coverage: ValueFlowCandidateCoverage;
}

export interface ValueFlowLocalCallCompletion {
  readonly callSiteRef: Ref;
  readonly executionRef: Ref;
  readonly callSpan: ValueFlowSpan;
  readonly invocationReceiptRef: Ref;
}

export type ValueFlowAdmissionStatus = "eligible" | "not_ready" | "unsupported";

export interface ValueFlowAdmission {
  readonly denominatorEligible: boolean;
  readonly status: ValueFlowAdmissionStatus;
  readonly reasons: readonly string[];
}

export interface ValueFlowProjectionResult {
  readonly projection: RelationshipProjection;
  readonly admission: ValueFlowAdmission;
}

export interface ValueFlowStudentEvidence {
  readonly candidateRef: Ref;
  readonly relationKind: RelationKind;
  readonly encoderVersion: string;
  readonly inputSchema: string;
  readonly xByOption: Readonly<Record<string, readonly number[]>>;
  readonly missingMode: readonly Readonly<{
    readonly block: string;
    readonly fieldRef: string;
    readonly reason: string;
    readonly slotIndex: number;
    readonly fill: number;
  }>[];
  readonly admission: ValueFlowAdmission;
}

function spanOf(sf: ts.SourceFile, node: ts.Node, startOffset = node.getStart(sf)): ValueFlowSpan {
  const start = sf.getLineAndCharacterOfPosition(startOffset);
  const end = sf.getLineAndCharacterOfPosition(node.getEnd());
  return Object.freeze({
    startLine: start.line + 1,
    startColumn: start.character + 1,
    endLine: end.line + 1,
    endColumn: end.character + 1,
  });
}

function spanKey(span: ValueFlowSpan): string {
  return `${span.startLine}:${span.startColumn}-${span.endLine}:${span.endColumn}`;
}

function siteRefFor(
  relPath: string,
  scopeChain: readonly string[],
  symbolName: string,
  kind: ValueFlowRawSiteKind,
  span: ValueFlowSpan,
  declRef: Ref | null,
): Ref {
  return `${relPath}#${scopeChain.join(".")}:${symbolName}@${kind}(${spanKey(span)})[decl:${declRef ?? "null"}]`;
}

function after(left: ValueFlowSpan, right: ValueFlowSpan): boolean {
  if (left.startLine !== right.startLine) return left.startLine > right.startLine;
  if (left.startColumn !== right.startColumn) return left.startColumn > right.startColumn;
  return false;
}

function before(left: ValueFlowSpan, right: ValueFlowSpan): boolean {
  if (left.startLine !== right.startLine) return left.startLine < right.startLine;
  if (left.startColumn !== right.startColumn) return left.startColumn < right.startColumn;
  return false;
}

function spanEndsAfter(left: ValueFlowSpan, right: ValueFlowSpan): boolean {
  if (left.endLine !== right.startLine) return left.endLine > right.startLine;
  if (left.endColumn !== right.startColumn) return left.endColumn > right.startColumn;
  return false;
}

function spanEndsBefore(left: ValueFlowSpan, right: ValueFlowSpan): boolean {
  if (left.endLine !== right.startLine) return left.endLine < right.startLine;
  return left.endColumn <= right.startColumn;
}

function spanEndAfter(left: ValueFlowSpan, right: ValueFlowSpan): boolean {
  if (left.endLine !== right.endLine) return left.endLine > right.endLine;
  return left.endColumn > right.endColumn;
}

function contains(outer: ValueFlowSpan | null, inner: ValueFlowSpan): boolean {
  if (outer === null) return false;
  if (outer.startLine < inner.startLine || (outer.startLine === inner.startLine && outer.startColumn <= inner.startColumn)) {
    if (outer.endLine > inner.endLine || (outer.endLine === inner.endLine && outer.endColumn >= inner.endColumn)) return true;
  }
  return false;
}

function bindingIdentifiers(name: ts.BindingName): readonly ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap(element =>
    ts.isBindingElement(element) ? bindingIdentifiers(element.name) : []);
}

function isLexicalDeclarationList(node: ts.Node | undefined): node is ts.VariableDeclarationList {
  return node !== undefined && ts.isVariableDeclarationList(node)
    && (node.flags & ts.NodeFlags.BlockScoped) !== 0;
}

function isUsingDeclarationList(node: ts.Node): node is ts.VariableDeclarationList {
  return ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Using) !== 0;
}

function parseErrorOf(sf: ts.SourceFile): string | null {
  const diagnostics = (sf as ts.SourceFile & {
    readonly parseDiagnostics?: readonly ts.Diagnostic[];
  }).parseDiagnostics ?? [];
  if (diagnostics.length === 0) return null;
  return diagnostics.map(diagnostic => {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
    return `TS${diagnostic.code}: ${message}`;
  }).join("; ");
}

function isStaticPropertyName(node: ts.Node): boolean {
  const parent = node.parent;
  return parent !== undefined
    && (ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent))
    && parent.name === node;
}

function isImportSpecifierName(node: ts.Node): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  if (ts.isImportSpecifier(parent) && parent.name === node) return true;
  if (ts.isImportClause(parent) && parent.name === node) return true;
  if (ts.isNamespaceImport(parent) && parent.name === node) return true;
  return false;
}

function isExportSpecifierName(node: ts.Node): boolean {
  const parent = node.parent;
  return parent !== undefined && ts.isExportSpecifier(parent) && parent.name === node;
}

function isAssignmentTarget(node: ts.Node): boolean {
  const parent = parenthesizedParent(node.parent);
  if (parent === undefined) return false;
  if (ts.isBinaryExpression(parent) && parent.left === node) {
    return isAssignmentBinary(parent);
  }
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return parent.operand === node
      && (parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken);
  }
  return false;
}

function isAssignmentBinary(node: ts.BinaryExpression): boolean {
  return node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    || isCompoundAssignmentBinary(node);
}

function isSupportedAssignmentBinary(node: ts.BinaryExpression): boolean {
  return node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isIdentifier(node.left);
}

function isCompoundAssignmentBinary(node: ts.BinaryExpression): boolean {
  return node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.MinusEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.AsteriskEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.SlashEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.PercentEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.AmpersandEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.BarEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.CaretEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.LessThanLessThanEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken;
}

function isComplexAssignment(node: ts.Node): boolean {
  return ts.isBinaryExpression(node)
    && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && !ts.isIdentifier(node.left);
}

function isShortCircuitBinary(node: ts.BinaryExpression): boolean {
  return node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    || node.operatorToken.kind === ts.SyntaxKind.BarBarToken
    || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
}

function isAssignmentInsideConditionalContext(node: ts.Node): boolean {
  let current = node;
  let parent = parenthesizedParent(current.parent);
  while (parent !== undefined) {
    if (ts.isConditionalExpression(parent) || (ts.isBinaryExpression(parent) && isShortCircuitBinary(parent))) {
      return true;
    }
    if (ts.isStatement(parent)) return false;
    current = parent;
    parent = parenthesizedParent(current.parent);
  }
  return false;
}

function isConditionallyEvaluatedExpression(node: ts.Node): boolean {
  let child = node;
  for (let parent = child.parent; parent !== undefined; parent = child.parent) {
    if (ts.isStatement(parent) || ts.isFunctionLike(parent)) return false;
    if ((ts.isConditionalExpression(parent) && child !== parent.condition)
      || (ts.isBinaryExpression(parent) && isShortCircuitBinary(parent) && child === parent.right)
      || (ts.isCallChain(parent) && parent.arguments.some(arg => arg === child))
      || (ts.isElementAccessChain(parent) && parent.argumentExpression === child)) return true;
    child = parent;
  }
  return false;
}

function containsNestedAssignment(node: ts.Node): boolean {
  let found = false;
  const visit = (current: ts.Node): void => {
    if (found) return;
    if (ts.isBinaryExpression(current) && isAssignmentBinary(current)) {
      found = true;
      return;
    }
    ts.forEachChild(current, visit);
  };
  visit(node);
  return found;
}

function parenthesizedParent(node: ts.Node | undefined): ts.Node | undefined {
  let current = node;
  while (current !== undefined && ts.isParenthesizedExpression(current)) {
    current = current.parent;
  }
  return current;
}

function writtenCallee(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function mayRunImplicitCode(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
    || ts.isSpreadElement(node) || ts.isSpreadAssignment(node) || ts.isTemplateSpan(node)
    || ts.isComputedPropertyName(node)) return true;
  if (ts.isPrefixUnaryExpression(node)) {
    return node.operator === ts.SyntaxKind.PlusToken || node.operator === ts.SyntaxKind.MinusToken
      || node.operator === ts.SyntaxKind.TildeToken;
  }
  return ts.isBinaryExpression(node) && !isAssignmentBinary(node) && !isShortCircuitBinary(node)
    && node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken
    && node.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken
    && node.operatorToken.kind !== ts.SyntaxKind.CommaToken
    && (!ts.isLiteralExpression(node.left) || !ts.isLiteralExpression(node.right));
}

function isBindingDeclarationName(node: ts.Node): boolean {
  const parent = node.parent;
  return parent !== undefined && (
    ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isClassLike(parent)) && parent.name === node)
    || (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node))
  );
}

function isFunctionName(node: ts.Node): boolean {
  const parent = node.parent;
  return parent !== undefined
    && (ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isMethodDeclaration(parent)
      || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent))
    && (parent as ts.FunctionLikeDeclaration).name === node;
}

function textOf(sf: ts.SourceFile, node: ts.Node, limit = 80): string {
  const text = sf.text.slice(node.getStart(sf), node.getEnd());
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

function erasedValueDeclaration(node: ts.Node): boolean {
  return ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node))
      && node.body === undefined)
    || (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(
      modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword,
    ) === true);
}

function containsArgumentsReference(node: ts.Node): true | undefined {
  if (ts.isIdentifier(node) && node.text === "arguments" && !isStaticPropertyName(node)) return true;
  return ts.forEachChild(node, containsArgumentsReference);
}

function walkSource(sourceText: string, relPath: string, javaScript: boolean): ValueFlowRawObservation {
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true,
    javaScript ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const sites: ValueFlowRawSite[] = [];
  const controlRecords: ValueFlowControlRecord[] = [];
  const unsupportedSyntaxRecords: ValueFlowUnsupportedSyntaxRecord[] = [];
  const implicitEffects: NonNullable<ValueFlowRawObservation["implicitEffects"]>[number][] = [];
  const branchParameterRefs = new Set<Ref>();
  const scopeStack: string[] = [];
  type LexicalScope = Readonly<{
    kind: "function" | "block";
    declarations: Map<string, Ref>;
  }>;
  const lexicalScopes: LexicalScope[] = [Object.freeze({
    kind: "block",
    declarations: new Map<string, Ref>(),
  })];
  let currentExecutionRef = `${relPath}#<program>`;
  type Frame = Readonly<{
    kinds: readonly string[];
    insideLoop: boolean;
  }>;
  const frameStack: Frame[] = [Object.freeze({ kinds: Object.freeze([]), insideLoop: false })];

  function currentLexicalScope(): LexicalScope {
    return lexicalScopes[lexicalScopes.length - 1] as LexicalScope;
  }

  function nearestFunctionScope(): LexicalScope {
    for (let index = lexicalScopes.length - 1; index >= 0; index -= 1) {
      const scope = lexicalScopes[index];
      if (scope?.kind === "function") return scope;
    }
    return lexicalScopes[0] as LexicalScope;
  }

  function declareIn(scope: LexicalScope, name: string, declRef: Ref): void {
    scope.declarations.set(name, declRef);
  }

  function declareVarIn(scope: LexicalScope, name: string, declRef: Ref): void {
    // Repeated `var` declarations share one hoisted binding; the first
    // declaration position remains the canonical identity for all uses.
    if (!scope.declarations.has(name)) scope.declarations.set(name, declRef);
  }

  function resolveDecl(name: string): Ref | null {
    for (let index = lexicalScopes.length - 1; index >= 0; index -= 1) {
      const declaration = lexicalScopes[index]?.declarations.get(name);
      if (declaration !== undefined) return declaration;
    }
    return null;
  }

  function pushBlockScope(): void {
    lexicalScopes.push(Object.freeze({
      kind: "block",
      declarations: new Map<string, Ref>(),
    }));
  }

  function popBlockScope(): void {
    lexicalScopes.pop();
  }

  function conditionalKinds(): readonly string[] {
    return frameStack.flatMap(frame => frame.kinds);
  }

  function insideLoop(): boolean {
    return frameStack.some(frame => frame.insideLoop);
  }

  function addSite(input: {
    readonly kind: ValueFlowRawSiteKind;
    readonly writeKind?: "declaration" | "assignment";
    readonly symbolName: string;
    readonly declRef: Ref | null;
    readonly calleeDeclRef?: Ref | null;
    readonly ownerDeclRef?: Ref | null;
    readonly span: ValueFlowSpan;
    readonly orderSpan?: ValueFlowSpan;
    readonly calleeName?: string | null;
    readonly ordinalIndex?: number | null;
    readonly positionalArity?: number | null;
    readonly expressionConditional?: boolean;
  }): void {
    const siteRef = siteRefFor(
      relPath,
      Object.freeze([...scopeStack]),
      input.symbolName,
      input.kind,
      input.span,
      input.declRef,
    );
    sites.push(Object.freeze({
      siteRef,
      kind: input.kind,
      writeKind: input.writeKind ?? null,
      symbolName: input.symbolName,
      declRef: input.declRef,
      calleeDeclRef: input.calleeDeclRef ?? null,
      ownerDeclRef: input.ownerDeclRef ?? null,
      executionRef: currentExecutionRef,
      span: input.span,
      // Declaration writes complete only after their initializer is evaluated,
      // so ordering uses the whole declaration instead of the bound name.
      orderSpan: input.orderSpan ?? input.span,
      scopeChain: Object.freeze([...scopeStack]),
      conditionalKinds: Object.freeze(input.expressionConditional ? [...conditionalKinds(), "expression_branch"] : conditionalKinds()),
      insideLoop: insideLoop(),
      calleeName: input.calleeName ?? null,
      ordinalIndex: input.ordinalIndex ?? null,
      positionalArity: input.positionalArity ?? null,
    }));
  }

  function touchedBindings(node: ts.Node): readonly Ref[] {
    const found = new Set<Ref>();
    function collect(child: ts.Node) {
      if (ts.isFunctionLike(child) || ts.isTypeNode(child)) return;
      if (ts.isIdentifier(child) && !isStaticPropertyName(child)) {
        const ref = resolveDecl(child.text);
        if (ref !== null) found.add(ref);
      }
      ts.forEachChild(child, collect);
    }
    collect(node);
    return [...found];
  }

  function declarationRefFor(name: string, span: ValueFlowSpan): Ref {
    return `${relPath}#${name}@decl(${spanKey(span)})`;
  }

  function declareLexicalBindings(name: ts.BindingName): void {
    const scope = currentLexicalScope();
    for (const identifier of bindingIdentifiers(name)) {
      declareIn(scope, identifier.text, declarationRefFor(identifier.text, spanOf(sf, identifier)));
    }
  }

  function predeclareDirectDeclarations(container: ts.SourceFile | ts.Block): void {
    for (const statement of container.statements) {
      if (erasedValueDeclaration(statement)) continue;
      if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name !== undefined) {
        const nameSpan = spanOf(sf, statement.name);
        declareIn(currentLexicalScope(), statement.name.text, declarationRefFor(statement.name.text, nameSpan));
      } else if (ts.isVariableStatement(statement)) {
        const blockScoped = isLexicalDeclarationList(statement.declarationList);
        const scope = nearestFunctionScope();
        for (const declaration of statement.declarationList.declarations) {
          if (blockScoped) {
            declareLexicalBindings(declaration.name);
          } else {
            for (const identifier of bindingIdentifiers(declaration.name)) {
              declareVarIn(scope, identifier.text, declarationRefFor(identifier.text, spanOf(sf, identifier)));
            }
          }
        }
      }
    }
  }

  function predeclareHoistedVarDeclarations(node: ts.Node, scope: LexicalScope): void {
    if (ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node) || erasedValueDeclaration(node)) return;
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
      for (const declaration of node.declarations) {
        for (const identifier of bindingIdentifiers(declaration.name)) {
          declareVarIn(scope, identifier.text, declarationRefFor(identifier.text, spanOf(sf, identifier)));
        }
      }
    }
    ts.forEachChild(node, child => predeclareHoistedVarDeclarations(child, scope));
  }

  function visit(node: ts.Node): void {
    if (erasedValueDeclaration(node) || ts.isTypeOnlyImportOrExportDeclaration(node)
      || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeParameterDeclaration(node)) return;
    if (ts.isTypeNode(node)) {
      // A class's base expression executes. Its type arguments and implements clauses do not.
      if (ts.isExpressionWithTypeArguments(node) && ts.isHeritageClause(node.parent)
        && node.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(node.parent.parent)) {
        visit(node.expression);
      }
      return;
    }
    if (mayRunImplicitCode(node)) {
      implicitEffects.push({ span: spanOf(sf, ts.isTemplateSpan(node) ? node.expression : node), executionRef: currentExecutionRef });
    }
    if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
      || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isConstructorDeclaration(node)
      || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
      const nameNode = (node as ts.FunctionLikeDeclaration).name;
      const computedName = nameNode !== undefined && ts.isComputedPropertyName(nameNode) ? nameNode : undefined;
      if (computedName !== undefined) visit(computedName);
      let ownerDeclRef: Ref | null = null;
      if (nameNode !== undefined && ts.isIdentifier(nameNode)) {
        const nameSpan = spanOf(sf, nameNode);
        ownerDeclRef = declarationRefFor(nameNode.text, nameSpan);
        if (ts.isFunctionDeclaration(node)) {
          declareIn(currentLexicalScope(), nameNode.text, ownerDeclRef);
        }
      }
      if (nameNode !== undefined && ts.isIdentifier(nameNode)) {
        scopeStack.push(nameNode.text);
      } else {
        scopeStack.push(`<anon:${spanKey(spanOf(sf, node))}>`);
      }
      const functionScope: LexicalScope = Object.freeze({
        kind: "function",
        declarations: new Map<string, Ref>(),
      });
      lexicalScopes.push(functionScope);
      const previousExecutionRef = currentExecutionRef;
      currentExecutionRef = ownerDeclRef ?? `${relPath}#<function@${spanKey(spanOf(sf, node))}>`;
      if (node.body !== undefined) {
        predeclareHoistedVarDeclarations(node.body, functionScope);
      }
      if (ownerDeclRef !== null && nameNode !== undefined && ts.isIdentifier(nameNode) && ts.isFunctionExpression(node)) {
        declareIn(functionScope, nameNode.text, ownerDeclRef);
      }
      const parameters = node.parameters.filter(param => !ts.isIdentifier(param.name) || param.name.text !== "this");
      const positionalArity = parameters.some(param => param.dotDotDotToken !== undefined) ? null : parameters.length;
      parameters.forEach((param, ordinalIndex) => {
        for (const identifier of bindingIdentifiers(param.name)) {
          const span = spanOf(sf, identifier);
          const declRef = declarationRefFor(identifier.text, span);
          declareIn(functionScope, identifier.text, declRef);
          if (identifier === param.name) {
            if (param.dotDotDotToken === undefined
              && (param.type === undefined || param.type.kind === ts.SyntaxKind.BooleanKeyword)) {
              branchParameterRefs.add(declRef);
            }
            addSite({
              kind: "param",
              symbolName: identifier.text,
              declRef,
              ownerDeclRef,
              span,
              ordinalIndex,
              positionalArity,
            });
          }
        }
      });
      ts.forEachChild(node, child => { if (child !== computedName) visit(child); });
      currentExecutionRef = previousExecutionRef;
      lexicalScopes.pop();
      scopeStack.pop();
      return;
    }

    if (ts.isClassStaticBlockDeclaration(node)) {
      const scope: LexicalScope = { kind: "function", declarations: new Map() };
      lexicalScopes.push(scope);
      predeclareHoistedVarDeclarations(node.body, scope);
      visit(node.body);
      lexicalScopes.pop();
      return;
    }
    if (ts.isBlock(node)) {
      pushBlockScope();
      predeclareDirectDeclarations(node);
      ts.forEachChild(node, visit);
      if (node.statements.some(statement => ts.isVariableStatement(statement) && isUsingDeclarationList(statement.declarationList))) {
        // The closing brace can run the registered disposers before the next statement.
        implicitEffects.push({ span: spanOf(sf, node, node.getEnd() - 1), executionRef: currentExecutionRef });
      }
      popBlockScope();
      return;
    }

    if (ts.isCatchClause(node)) {
      pushBlockScope();
      if (node.variableDeclaration !== undefined) {
        declareLexicalBindings(node.variableDeclaration.name);
      }
      ts.forEachChild(node, visit);
      popBlockScope();
      return;
    }

    if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) {
        unsupportedSyntaxRecords.push(Object.freeze({
          kind: "unary_write",
          reason: "increment_out_of_slice",
          span: spanOf(sf, node),
          executionRef: currentExecutionRef,
          touchedBindings: touchedBindings(node),
        }));
      }
    }

    if (ts.isClassLike(node)) {
      unsupportedSyntaxRecords.push(Object.freeze({
        kind: "external_execution", reason: "control_flow_out_of_slice", span: spanOf(sf, node), executionRef: currentExecutionRef,
      }));
      pushBlockScope();
      if (node.name !== undefined) declareLexicalBindings(node.name);
      ts.forEachChild(node, visit);
      popBlockScope();
      return;
    }
    if (ts.isTryStatement(node)) {
      unsupportedSyntaxRecords.push(Object.freeze({
        kind: "try",
        reason: "control_flow_out_of_slice",
        span: spanOf(sf, node),
        executionRef: currentExecutionRef,
      }));
    } else if (ts.isSwitchStatement(node)) {
      unsupportedSyntaxRecords.push(Object.freeze({
        kind: "switch",
        reason: "control_flow_out_of_slice",
        span: spanOf(sf, node),
        executionRef: currentExecutionRef,
      }));
    } else if (ts.isWithStatement(node)) {
      unsupportedSyntaxRecords.push(Object.freeze({
        kind: "with",
        reason: "control_flow_out_of_slice",
        span: spanOf(sf, node),
        executionRef: currentExecutionRef,
      }));
    } else if (ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)
      || ts.isAwaitExpression(node) || ts.isYieldExpression(node)) {
      unsupportedSyntaxRecords.push(Object.freeze({
        kind: "external_execution",
        reason: "control_flow_out_of_slice",
        span: spanOf(sf, node),
        executionRef: currentExecutionRef,
      }));
    } else if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
      unsupportedSyntaxRecords.push(Object.freeze({
        kind: "abrupt_completion",
        reason: "control_flow_out_of_slice",
        span: spanOf(sf, node),
        executionRef: currentExecutionRef,
        abruptKind: ts.isReturnStatement(node) ? "return" : "throw",
      }));
    }

    if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent)) {
      if (isUsingDeclarationList(node.parent)) {
        // Each initializer is registered before the next declarator evaluates.
        implicitEffects.push({ span: spanOf(sf, node), executionRef: currentExecutionRef, afterInitializer: true });
      }
      const blockScoped = isLexicalDeclarationList(node.parent);
      const scope = blockScoped ? currentLexicalScope() : nearestFunctionScope();
      for (const identifier of bindingIdentifiers(node.name)) {
        const declSpan = spanOf(sf, identifier);
        let declRef: Ref;
        if (blockScoped) {
          declRef = declarationRefFor(identifier.text, declSpan);
          declareIn(scope, identifier.text, declRef);
        } else {
          declRef = scope.declarations.get(identifier.text)
            ?? declarationRefFor(identifier.text, declSpan);
          declareVarIn(scope, identifier.text, declRef);
        }
        // An uninitialized `var x;` only establishes the hoisted binding; it
        // performs no assignment and must not be recorded as a write.
        if (identifier === node.name && (blockScoped || node.initializer !== undefined)) {
          addSite({
            kind: "write",
            writeKind: "declaration",
            symbolName: identifier.text,
            declRef,
            span: declSpan,
            orderSpan: spanOf(sf, node),
          });
        }
      }
      if (!ts.isIdentifier(node.name) && node.initializer !== undefined) {
        unsupportedSyntaxRecords.push(Object.freeze({
          kind: "complex_assignment",
          reason: "assignment_out_of_slice",
          span: spanOf(sf, node),
          executionRef: currentExecutionRef,
        }));
      }
    } else if (ts.isBinaryExpression(node) && isAssignmentBinary(node)) {
      if (isComplexAssignment(node)) {
        unsupportedSyntaxRecords.push(Object.freeze({
          kind: "complex_assignment",
          reason: "assignment_out_of_slice",
          span: spanOf(sf, node),
          executionRef: currentExecutionRef,
          touchedBindings: touchedBindings(node),
        }));
        return;
      }
      if (isCompoundAssignmentBinary(node)) {
        unsupportedSyntaxRecords.push(Object.freeze({
          kind: "compound_assignment",
          reason: "assignment_out_of_slice",
          span: spanOf(sf, node),
          executionRef: currentExecutionRef,
          touchedBindings: touchedBindings(node),
        }));
        return;
      }
      if (isAssignmentInsideConditionalContext(node)) {
        unsupportedSyntaxRecords.push(Object.freeze({
          kind: "conditional_assignment",
          reason: "assignment_out_of_slice",
          span: spanOf(sf, node),
          executionRef: currentExecutionRef,
          touchedBindings: touchedBindings(node),
        }));
        return;
      }
      if (containsNestedAssignment(node.right)) {
        unsupportedSyntaxRecords.push(Object.freeze({
          kind: "nested_assignment",
          reason: "assignment_out_of_slice",
          span: spanOf(sf, node),
          executionRef: currentExecutionRef,
          touchedBindings: touchedBindings(node),
        }));
        return;
      }
      if (isSupportedAssignmentBinary(node)) {
        const assignmentTarget = node.left as ts.Identifier;
        const declRef = resolveDecl(assignmentTarget.text);
        if (declRef !== null) {
          addSite({
            kind: "write",
            writeKind: "assignment",
            symbolName: assignmentTarget.text,
            declRef,
            span: spanOf(sf, assignmentTarget),
            // The LHS identifier remains the site anchor, but the write does
            // not complete until the RHS has been evaluated.
            orderSpan: spanOf(sf, node),
          });
        }
      }
    } else if (ts.isCallExpression(node)) {
      const calleeExpression = writtenCallee(node.expression);
      const calleeName = ts.isIdentifier(calleeExpression)
        ? calleeExpression.text
        : textOf(sf, calleeExpression);
      const calleeDeclRef = ts.isIdentifier(calleeExpression)
        ? resolveDecl(calleeExpression.text)
        : null;
      // Keep every call, including zero-argument calls, so a reaching-def
      // interval that crosses an uncaptured call effect stays isolated.
      addSite({
        kind: "call",
        symbolName: calleeName,
        declRef: null,
        calleeDeclRef,
        span: spanOf(sf, node),
        calleeName,
        ordinalIndex: null,
      });
      if (ts.isIdentifier(calleeExpression)) {
        const positionalArity = node.arguments.some(ts.isSpreadElement) ? null : node.arguments.length;
        node.arguments.forEach((argument, ordinalIndex) => {
          addSite({
            kind: "call_arg",
            symbolName: sf.text.slice(argument.getStart(sf), argument.getEnd()).slice(0, 80),
            declRef: null,
            calleeDeclRef,
            span: spanOf(sf, argument),
            calleeName: calleeExpression.text,
            ordinalIndex,
            positionalArity,
          });
        });
      }
    }

    if (ts.isIfStatement(node)) {
      if (frameStack.some(frame => frame.kinds.some(kind => kind === "if_true" || kind === "if_false"))) {
        unsupportedSyntaxRecords.push(Object.freeze({
          kind: "nested_if",
          reason: "control_flow_out_of_slice",
          span: spanOf(sf, node),
          executionRef: currentExecutionRef,
        }));
      }
      const conditionSpan = spanOf(sf, node.expression);
      const conditionRef = ts.isIdentifier(node.expression) ? resolveDecl(node.expression.text) : null;
      const trueBranchSpan = spanOf(sf, node.thenStatement);
      const falseBranchSpan = node.elseStatement === undefined ? null : spanOf(sf, node.elseStatement);
      controlRecords.push(Object.freeze({
        kind: "if",
        conditionSpan,
        conditionParameterRef: conditionRef !== null && branchParameterRefs.has(conditionRef) ? conditionRef : null,
        trueBranchSpan,
        falseBranchSpan,
        hasElse: node.elseStatement !== undefined,
        executionRef: currentExecutionRef,
      }));
      visit(node.expression);
      frameStack.push(Object.freeze({ kinds: Object.freeze(["if_true"]), insideLoop: insideLoop() }));
      visit(node.thenStatement);
      frameStack.pop();
      if (node.elseStatement !== undefined) {
        frameStack.push(Object.freeze({ kinds: Object.freeze(["if_false"]), insideLoop: insideLoop() }));
        visit(node.elseStatement);
        frameStack.pop();
      }
      return;
    }

    if (ts.isWhileStatement(node) || ts.isDoStatement(node)
      || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      const body = node.statement;
      const bodySpan = spanOf(sf, body);
      const initializer = "initializer" in node ? node.initializer : undefined;
      const bindings = isLexicalDeclarationList(initializer) ? initializer.declarations : undefined;
      if (bindings !== undefined) {
        pushBlockScope();
        for (const declaration of bindings) {
          declareLexicalBindings(declaration.name);
        }
      }
      controlRecords.push(Object.freeze({
        kind: "loop",
        conditionSpan: spanOf(sf, node),
        conditionParameterRef: null,
        trueBranchSpan: bodySpan,
        falseBranchSpan: null,
        hasElse: false,
        executionRef: currentExecutionRef,
      }));
      frameStack.push(Object.freeze({ kinds: Object.freeze(["loop_body"]), insideLoop: true }));
      visit(body);
      frameStack.pop();
      if (bindings !== undefined) popBlockScope();
      return;
    }

    if (ts.isIdentifier(node)) {
      const declRef = resolveDecl(node.text);
      const isRead =
        declRef !== null
        && !isStaticPropertyName(node)
        && !isImportSpecifierName(node)
        && !isExportSpecifierName(node)
        && !isAssignmentTarget(node)
        && !isBindingDeclarationName(node)
        && !isFunctionName(node);
      if (isRead) {
        addSite({
          kind: "read",
          symbolName: node.text,
          declRef,
          span: spanOf(sf, node),
          expressionConditional: isConditionallyEvaluatedExpression(node),
        });
      }
    }

    ts.forEachChild(node, visit);
  }

  if (!sf.isDeclarationFile) {
    predeclareDirectDeclarations(sf);
    visit(sf);
  }
  const unique = [...new Map(sites.map(site => [site.siteRef, site] as const)).values()];
  return Object.freeze({
    relPath,
    parseError: parseErrorOf(sf),
    sites: Object.freeze(unique),
    controlRecords: Object.freeze(controlRecords),
    unsupportedSyntaxRecords: Object.freeze(unsupportedSyntaxRecords),
    ...(implicitEffects.length === 0 ? {} : { implicitEffects: Object.freeze(implicitEffects) }),
    ...(javaScript ? { usesArguments: containsArgumentsReference(sf) === true } : {}),
  });
}

export function observeValueFlowSource(input: Readonly<{
  relPath: string;
  sourceText: string;
  javaScript?: boolean;
}>): ValueFlowRawObservation {
  return walkSource(input.sourceText, input.relPath, input.javaScript === true);
}

function siteByRef(observation: ValueFlowRawObservation, siteRef: Ref | null): ValueFlowRawSite | null {
  if (siteRef === null) return null;
  return observation.sites.find(site => site.siteRef === siteRef) ?? null;
}

function observedSide(side: ValueFlowCandidateSide): boolean {
  return side.observed && side.siteRef !== null;
}

export function enumerateValueFlowCandidates(
  observation: ValueFlowRawObservation,
  focus?: Readonly<{ direction: "origin" | "sink"; siteRef: Ref }>,
): readonly ValueFlowRelationshipCandidate[] {
  const writes = observation.sites.filter(site => site.kind === "write"
    && (focus?.direction !== "sink" || site.siteRef === focus.siteRef));
  const reads = observation.sites.filter(site => site.kind === "read"
    && (focus?.direction !== "origin" || site.siteRef === focus.siteRef));
  const candidates: ValueFlowRelationshipCandidate[] = [];
  for (const write of writes) {
    for (const read of reads) {
      if (write.declRef === null || write.declRef !== read.declRef) continue;
      // A read only observes a write that has already completed, so ordering
      // compares the write completion against the read anchor start.
      if (!spanEndsBefore(write.orderSpan, read.span)) continue;
      candidates.push(Object.freeze({
        candidateRef: `cand:${write.siteRef}->${read.siteRef}`,
        relationKind: "reaching_def",
        source: Object.freeze({ observed: true, siteRef: write.siteRef, role: "write", ordinalIndex: null }),
        sink: Object.freeze({ observed: true, siteRef: read.siteRef, role: "read", ordinalIndex: null }),
        coverage: Object.freeze({ orderObserved: true, bodyObserved: true }),
      }));
    }
  }
  if (focus !== undefined) return candidates;
  return Object.freeze([...candidates, ...enumerateValueFlowParameterCandidates(
    observation.sites.filter(site => site.kind === "call_arg"),
    observation.sites.filter(site => site.kind === "param"),
  )]);
}

export function enumerateValueFlowParameterCandidates(calls: readonly ValueFlowRawSite[], params: readonly ValueFlowRawSite[]) {
  const candidates: ValueFlowRelationshipCandidate[] = [];
  for (const call of calls) {
    if (call.ordinalIndex === null) continue;
    for (const param of params) {
      if (param.ordinalIndex === null) continue;
      candidates.push(Object.freeze({
        candidateRef: `cand:${call.siteRef}->${param.siteRef}`,
        relationKind: "arg_to_param",
        source: Object.freeze({
          observed: true,
          siteRef: call.siteRef,
          role: "argument",
          ordinalIndex: call.ordinalIndex,
        }),
        sink: Object.freeze({
          observed: true,
          siteRef: param.siteRef,
          role: "parameter",
          ordinalIndex: param.ordinalIndex,
        }),
        coverage: Object.freeze({ orderObserved: true, bodyObserved: true }),
      }));
    }
  }
  return Object.freeze(candidates);
}

function known<T>(value: T, evidenceRefs: readonly string[]): Observed<T> {
  return Object.freeze({ state: "known", value, evidenceRefs });
}

function missing(evidenceRefs: readonly string[], reason = "not_requested"): Observed<never> {
  return Object.freeze({ state: "not_observed", reason, evidenceRefs }) as Observed<never>;
}

function observationFailed(evidenceRefs: readonly string[]): Observed<never> {
  return Object.freeze({
    state: "missing",
    reason: "observation_failed",
    evidenceRefs,
  }) as Observed<never>;
}

function unsupportedNoValue(evidenceRefs: readonly string[]): Observed<never> {
  return Object.freeze({
    state: "unsupported",
    reason: "unsupported_pattern",
    evidenceRefs,
  }) as Observed<never>;
}

function unsupportedWithValue<T>(value: T, evidenceRefs: readonly string[]): Observed<T> {
  return Object.freeze({
    state: "unsupported",
    reason: "unsupported_pattern",
    value,
    evidenceRefs,
  });
}

function roleValue(role: ValueFlowCandidateSide["role"], ordinalIndex: number | null): RoleAndOrdinalValue {
  const roleIndex = role === "write" || role === "read"
    ? 1
    : role === "argument" || role === "parameter"
      ? 2
      : 0;
  return Object.freeze({ roleIndex, ordinalIndex: ordinalIndex ?? 0 });
}

function ordinalOutOfSlice(side: ValueFlowCandidateSide): boolean {
  return side.ordinalIndex !== null && side.ordinalIndex > VALUE_FLOW_PARTIAL_ORDINAL_SLICE;
}

interface InterveningWrite {
  readonly siteRef: Ref;
  readonly symbolName: string;
  readonly span: ValueFlowSpan;
  readonly orderSpan: ValueFlowSpan;
  readonly conditionalKinds: readonly string[];
}

function interveningWrites(
  observation: ValueFlowRawObservation,
  sourceDeclRef: Ref,
  sourceSiteRef: Ref,
  sourceExecutionRef: Ref,
  sourceOrderSpan: ValueFlowSpan,
  sinkSpan: ValueFlowSpan,
  predicate: (declRef: Ref) => boolean,
): readonly InterveningWrite[] {
  return Object.freeze(observation.sites
    .filter(site => site.kind === "write")
    .filter((site): site is ValueFlowRawSite & { readonly declRef: Ref } => site.declRef !== null)
    // Count every actual write in the source execution domain, including
    // declaration writes with initializers (for example repeated `var`).
    .filter(site => site.executionRef === sourceExecutionRef)
    .filter(site => site.siteRef !== sourceSiteRef
      && spanEndAfter(site.orderSpan, sourceOrderSpan)
      && spanEndsBefore(site.orderSpan, sinkSpan))
    .filter(site => predicate(site.declRef))
    .sort((left, right) => {
      if (left.orderSpan.endLine !== right.orderSpan.endLine) return left.orderSpan.endLine - right.orderSpan.endLine;
      return left.orderSpan.endColumn - right.orderSpan.endColumn;
    })
    .map(site => Object.freeze({
      siteRef: site.siteRef,
      symbolName: site.symbolName,
      span: site.span,
      orderSpan: site.orderSpan,
      conditionalKinds: site.conditionalKinds,
    })));
}

interface BranchCount {
  readonly writeBranches: number;
  readonly feasibleBranches: number;
  readonly decided: boolean;
}

function branchCoverage(
  observation: ValueFlowRawObservation,
  writes: readonly InterveningWrite[],
): BranchCount {
  const ifs = observation.controlRecords.filter(record => record.kind === "if");
  const relevant = ifs.filter(record =>
    writes.some(write => contains(record.trueBranchSpan, write.span)
      || contains(record.falseBranchSpan, write.span)));
  if (relevant.length !== 1) {
    return Object.freeze({ writeBranches: 0, feasibleBranches: 0, decided: false });
  }
  const record = relevant[0] as ValueFlowControlRecord;
  const trueHas = writes.some(write => contains(record.trueBranchSpan, write.span));
  const falseHas = record.hasElse
    ? writes.some(write => contains(record.falseBranchSpan, write.span))
    : false;
  const writeBranches = (trueHas ? 1 : 0) + (falseHas ? 1 : 0);
  const feasibleBranches = 2;
  return Object.freeze({ writeBranches, feasibleBranches, decided: true });
}

function loopFlowUnsupported(
  observation: ValueFlowRawObservation,
  sourceSpan: ValueFlowSpan,
  sinkSpan: ValueFlowSpan,
  sourceExecutionRef: Ref,
): boolean {
  // The accepted slice declares every loop out of scope, so any loop that
  // overlaps the source-to-sink interval must stay isolated. This also covers
  // header forms (for-initializer / incrementor) that are not otherwise walked.
  return observation.controlRecords.some(record =>
    record.kind === "loop"
    && record.executionRef === sourceExecutionRef
    && before(record.conditionSpan, sinkSpan)
    && spanEndsAfter(record.conditionSpan, sourceSpan));
}

function callEffectUncovered(
  observation: ValueFlowRawObservation,
  sourceSpan: ValueFlowSpan,
  sinkSpan: ValueFlowSpan,
  sourceExecutionRef: Ref,
  completedCall?: ValueFlowLocalCallCompletion,
): boolean {
  return observation.sites.some(site =>
    site.kind === "call"
    && site.executionRef === sourceExecutionRef
    && after(site.span, sourceSpan)
    && spanEndsBefore(site.span, sinkSpan)
    && !(completedCall?.callSiteRef === site.siteRef && completedCall.executionRef === site.executionRef
      && spanKey(completedCall.callSpan) === spanKey(site.span)));
}

function orderFlowForReachingDef(
  observation: ValueFlowRawObservation,
  candidate: ValueFlowRelationshipCandidate,
  source: ValueFlowRawSite,
  sink: ValueFlowRawSite,
  completedCall?: ValueFlowLocalCallCompletion,
): Readonly<{
  readonly value: OrderFlowAndCoverageValue;
  readonly unsupported: boolean;
  readonly reasons: readonly string[];
}> {
  const flowReason = unsupportedFlowReason(candidate, observation, source, sink, completedCall);
  if (flowReason !== null) {
    return Object.freeze({
      value: Object.freeze({ orderFlowIndex: 0, coverageIndex: 2 }),
      unsupported: true,
      reasons: Object.freeze([flowReason]),
    });
  }
  const sourceDeclRef = source.declRef as Ref;
  const same = interveningWrites(
    observation,
    sourceDeclRef,
    source.siteRef,
    source.executionRef,
    source.orderSpan,
    sink.span,
    declRef => declRef === sourceDeclRef,
  );
  const other = interveningWrites(
    observation,
    sourceDeclRef,
    source.siteRef,
    source.executionRef,
    source.orderSpan,
    sink.span,
    declRef => declRef !== sourceDeclRef,
  );
  let orderFlowIndex = 0;
  if (!candidate.coverage.orderObserved) {
    orderFlowIndex = 0;
  } else if (same.length === 0) {
    if (other.length === 0) {
      orderFlowIndex = 1;
    } else if (other.every(write => write.conditionalKinds.length === 0)) {
      orderFlowIndex = 4;
    } else if (other.every(write => write.conditionalKinds.length > 0)) {
      orderFlowIndex = 5;
    } else {
      orderFlowIndex = 0;
    }
  } else {
    const unconditional = same.filter(write => write.conditionalKinds.length === 0);
    const conditional = same.filter(write => write.conditionalKinds.length > 0);
    if (unconditional.length > 0 && conditional.length === 0) {
      orderFlowIndex = 2;
    } else if (unconditional.length === 0 && conditional.length === 1) {
      orderFlowIndex = 3;
    } else if (unconditional.length > 0 && conditional.length > 0) {
      const firstConditional = same.findIndex(write => write.conditionalKinds.length > 0);
      const uncondBefore = same.slice(0, firstConditional).every(write => write.conditionalKinds.length === 0);
      const condAfter = same.slice(firstConditional).every(write => write.conditionalKinds.length > 0);
      orderFlowIndex = uncondBefore && condAfter ? 6 : 0;
    } else if (conditional.length >= 2) {
      const branch = branchCoverage(observation, conditional);
      if (branch.decided && branch.writeBranches === branch.feasibleBranches) {
        orderFlowIndex = 8;
      } else if (branch.decided && branch.writeBranches === 1) {
        orderFlowIndex = 9;
      } else {
        orderFlowIndex = 0;
      }
    }
  }
  const coverageIndex = candidate.coverage.orderObserved && candidate.coverage.bodyObserved ? 2 : 0;
  return Object.freeze({
    value: Object.freeze({ orderFlowIndex, coverageIndex }),
    unsupported: false,
    reasons: Object.freeze([]),
  });
}

function unsupportedFlowReason(
  candidate: ValueFlowRelationshipCandidate,
  observation: ValueFlowRawObservation,
  source: ValueFlowRawSite | null,
  sink: ValueFlowRawSite | null,
  completedCall?: ValueFlowLocalCallCompletion,
): string | null {
  if (source === null || sink === null) return null;
  if (candidate.relationKind === "reaching_def" && sink.conditionalKinds.length > 0) {
    return "branch_sink_out_of_slice";
  }
  if (candidate.relationKind === "reaching_def" && source.executionRef !== sink.executionRef) {
    return "execution_domain_out_of_slice";
  }
  if (candidate.relationKind === "reaching_def"
    && callEffectUncovered(observation, source.span, sink.span, source.executionRef, completedCall)) {
    return "call_effect_out_of_slice";
  }
  const syntaxRecord = observation.unsupportedSyntaxRecords.find(record => {
    if (record.executionRef !== source.executionRef) return false;
    if (record.kind === "abrupt_completion") {
      // The return or throw expression is evaluated before control can leave.
      return candidate.relationKind === "reaching_def" && spanEndsBefore(record.span, sink.span);
    }
    return before(record.span, sink.span) && spanEndsAfter(record.span, source.span);
  });
  if (syntaxRecord !== undefined) return syntaxRecord.reason;
  if (candidate.relationKind === "reaching_def"
    && loopFlowUnsupported(observation, source.span, sink.span, source.executionRef)) {
    return "control_flow_out_of_slice";
  }
  return null;
}

function bindingForArgToParam(
  observation: ValueFlowRawObservation,
  candidate: ValueFlowRelationshipCandidate,
  source: ValueFlowRawSite | null,
  sink: ValueFlowRawSite | null,
): BindingResolutionCode {
  if (!observedSide(candidate.source) || !observedSide(candidate.sink)) return "unresolved";
  const calleeDeclRef = source?.calleeDeclRef ?? null;
  const paramOwnerDeclRef = sink?.ownerDeclRef ?? null;
  if (calleeDeclRef === null || paramOwnerDeclRef === null) return "unresolved";
  return calleeDeclRef === paramOwnerDeclRef ? "same_callee" : "different_callee";
}

export function projectValueFlowRelationship(
  candidate: ValueFlowRelationshipCandidate,
  observation: ValueFlowRawObservation,
  completedCall?: ValueFlowLocalCallCompletion,
): ValueFlowProjectionResult {
  const evidenceRefs = Object.freeze([`ev:${candidate.candidateRef}`,
    ...(completedCall === undefined ? [] : [completedCall.invocationReceiptRef])]);
  const source = siteByRef(observation, candidate.source.siteRef);
  const sink = siteByRef(observation, candidate.sink.siteRef);
  const sourceOrdinalOutOfSlice = ordinalOutOfSlice(candidate.source);
  const sinkOrdinalOutOfSlice = ordinalOutOfSlice(candidate.sink);
  const maxArity = VALUE_FLOW_PARTIAL_ORDINAL_SLICE + 1;
  const sourceArityOutOfSlice = source?.kind === "call_arg"
    && (source.positionalArity === null || source.positionalArity > maxArity);
  const sinkArityOutOfSlice = sink?.kind === "param"
    && (sink.positionalArity === null || sink.positionalArity > maxArity);
  const reasons: string[] = [];
  let status: ValueFlowAdmissionStatus = "eligible";
  let denominatorEligible = true;

  if (observation.parseError !== null) {
    reasons.push("observation_failed");
    status = "not_ready";
  } else if (sourceOrdinalOutOfSlice || sinkOrdinalOutOfSlice || sourceArityOutOfSlice || sinkArityOutOfSlice) {
    reasons.push(sourceOrdinalOutOfSlice || sinkOrdinalOutOfSlice ? "ordinal_out_of_slice" : "arity_out_of_slice");
    denominatorEligible = false;
    status = "unsupported";
  }
  if (source !== null && sink !== null
    && !observation.parseError) {
    const flowReason = unsupportedFlowReason(candidate, observation, source, sink, completedCall);
    if (flowReason !== null) {
      reasons.push(flowReason);
      denominatorEligible = false;
      status = "unsupported";
    }
  }
  if (observation.parseError === null
    && (!candidate.coverage.orderObserved || !candidate.coverage.bodyObserved)) {
    if (status === "eligible") status = "not_ready";
    if (!candidate.coverage.orderObserved) reasons.push("order_flow_not_observed");
    if (!candidate.coverage.bodyObserved) reasons.push("branch_body_not_observed");
  }

  const relationKind = candidate.relationKind;
  const bindingResolution = relationKind === "arg_to_param"
    ? bindingForArgToParam(observation, candidate, source, sink)
    : "not_applicable";

  let orderFlow: Observed<OrderFlowAndCoverageValue>;
  if (observation.parseError !== null) {
    orderFlow = observationFailed(evidenceRefs);
  } else if (relationKind === "arg_to_param") {
    const coverageIndex = candidate.coverage.orderObserved && candidate.coverage.bodyObserved ? 2 : 0;
    orderFlow = known(Object.freeze({ orderFlowIndex: 7, coverageIndex }), evidenceRefs);
  } else if (source !== null && sink !== null) {
    const order = orderFlowForReachingDef(observation, candidate, source, sink, completedCall);
    orderFlow = order.unsupported
      ? unsupportedWithValue(order.value, evidenceRefs)
      : known(order.value, evidenceRefs);
  } else {
    orderFlow = missing(evidenceRefs);
  }

  const sourceRole = sourceOrdinalOutOfSlice || sourceArityOutOfSlice
    ? unsupportedNoValue(evidenceRefs)
    : observedSide(candidate.source)
      ? known(roleValue(candidate.source.role, candidate.source.ordinalIndex), evidenceRefs)
      : known(roleValue("unknown", null), evidenceRefs);
  const sinkRole = sinkOrdinalOutOfSlice || sinkArityOutOfSlice
    ? unsupportedNoValue(evidenceRefs)
    : observedSide(candidate.sink)
      ? known(roleValue(candidate.sink.role, candidate.sink.ordinalIndex), evidenceRefs)
      : known(roleValue("unknown", null), evidenceRefs);

  const projection: RelationshipProjection = Object.freeze({
    relationKind: known(relationKind, evidenceRefs),
    sourceSiteRef: observedSide(candidate.source) ? known(candidate.source.siteRef as Ref, evidenceRefs) : missing(evidenceRefs),
    sinkSiteRef: observedSide(candidate.sink) ? known(candidate.sink.siteRef as Ref, evidenceRefs) : missing(evidenceRefs),
    sourceRoleAndOrdinal: sourceRole,
    sinkRoleAndOrdinal: sinkRole,
    orderFlowAndCoverage: orderFlow,
    bindingResolution: known(bindingResolution, evidenceRefs),
    evidenceRefs,
  });

  return Object.freeze({
    projection,
    admission: Object.freeze({
      denominatorEligible,
      status,
      reasons: Object.freeze(reasons),
    }),
  });
}

export function prepareValueFlowRelationshipContext(
  candidate: ValueFlowRelationshipCandidate,
  observation: ValueFlowRawObservation,
  completedCall?: ValueFlowLocalCallCompletion,
): Readonly<{ episode: RelationStepEpisode; context: StepContext; admission: ValueFlowAdmission }> {
  const result = projectValueFlowRelationship(candidate, observation, completedCall);
  const evidenceRefs = result.projection.evidenceRefs;
  const failureMode = result.admission.status === "eligible"
    ? null
    : result.admission.reasons.join(",");
  const episode: RelationStepEpisode = Object.freeze({
    sampleId: candidate.candidateRef,
    stepId: DEFAULT_RELATION_STEP_ID,
    requestId: "req:value-flow-relationship-adapter",
    sourceGroup: "value-flow-relationship-adapter",
    language: observation.usesArguments === undefined ? "ts" : "js",
    semanticStratum: "value_flow",
    partition: "dev",
    entryFile: observation.relPath,
    targetRef: candidate.candidateRef,
    observedFacts: Object.freeze([
      `relation:${candidate.relationKind}`,
      `source:${candidate.source.siteRef ?? "unresolved"}`,
      `sink:${candidate.sink.siteRef ?? "unresolved"}`,
    ]),
    pendingRelationRef: candidate.candidateRef,
    relationshipProjection: result.projection,
    evidenceRefs,
    failureMode,
    derivationFamily: "value-flow-relationship-adapter",
    adapterRef: VALUE_FLOW_PROJECTION_ADAPTER_ID,
  });
  const context = relationStepContext(episode);
  const candidates = context.candidateGroup.candidates.filter(item => item.optionSemantics.startsWith("judge="));
  return {
    episode,
    admission: result.admission,
    context: {
      ...context,
      candidateGroup: { ...context.candidateGroup, count: candidates.length, candidates },
    },
  };
}

export function encodeValueFlowRelationshipStudent(
  candidate: ValueFlowRelationshipCandidate,
  observation: ValueFlowRawObservation,
): ValueFlowStudentEvidence {
  const { context, admission } = prepareValueFlowRelationshipContext(candidate, observation);
  const encoded = encodeUnifiedCandidateGroup(context);
  const xByOption: Record<string, readonly number[]> = {};
  const missingMode: (ValueFlowStudentEvidence["missingMode"][number])[] = [];
  context.candidateGroup.candidates.forEach((candidateItem, index) => {
    const item = encoded[index];
    if (item === undefined) throw new TypeError(`encoder missing candidate ${candidateItem.candidateRef}`);
    xByOption[candidateItem.optionSemantics] = item.vector;
    if (candidateItem.optionSemantics === "judge=unknown") {
      missingMode.push(...item.missingMode.map(entry => Object.freeze({ ...entry })));
    }
  });
  return Object.freeze({
    candidateRef: candidate.candidateRef,
    relationKind: candidate.relationKind,
    encoderVersion: UNIFIED_ENCODER_VERSION,
    inputSchema: UNIFIED_INPUT_SCHEMA,
    xByOption: Object.freeze(xByOption),
    missingMode: Object.freeze(missingMode),
    admission,
  });
}
