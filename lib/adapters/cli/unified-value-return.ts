import ts from "typescript";
import { isPlainJavaScriptSourceName } from "../../filters/tsjs-symbol-table-policy.js";
import { encodeUnifiedCandidateGroup, type FeatureThresholds } from "../../training/unified-encoder.js";
import { forwardUnifiedScore, type UnifiedTensors } from "../../training/unified-forward.js";
import { relationStepContext } from "../../training/unified-step-context-builder.js";
import type {
  ValueFlowLocalCallCompletion, ValueFlowRawObservation, ValueFlowRawSite, ValueFlowSpan,
} from "../../training/value-flow-relationship-adapter.js";

type OffsetSpan = { offset: number; endOffset: number };
type ConfirmedCall = {
  source: OffsetSpan & { file: string };
  target: OffsetSpan & { file: string; name: string };
  callerSpan: OffsetSpan;
  targetSpan: OffsetSpan;
};

function scalar(node: ts.Expression | undefined) {
  return node !== undefined && (ts.isNumericLiteral(node) || ts.isStringLiteral(node)
    || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword);
}

function offsetSpan(ast: ts.SourceFile, span: ValueFlowSpan): OffsetSpan {
  return {
    offset: ast.getPositionOfLineAndCharacter(span.startLine - 1, span.startColumn - 1),
    endOffset: ast.getPositionOfLineAndCharacter(span.endLine - 1, span.endColumn - 1),
  };
}

function matches(ast: ts.SourceFile, node: ts.Node, span: OffsetSpan) {
  return node.getStart(ast) === span.offset && node.getEnd() === span.endOffset;
}

function nodeSpan(ast: ts.SourceFile, node: ts.Node): OffsetSpan {
  return { offset: node.getStart(ast), endOffset: node.getEnd() };
}

export function observeLocalReturnCall(text: string, file: string, read: ValueFlowRawSite, observation: ValueFlowRawObservation) {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  if (read.kind !== "read" || read.declRef === null || observation.relPath !== file) return null;
  const readSpan = offsetSpan(ast, read.span);
  const caller = ast.statements.find((node): node is ts.FunctionDeclaration => {
    if (!ts.isFunctionDeclaration(node) || node.body === undefined) return false;
    const last = node.body.statements.at(-1);
    return last !== undefined && ts.isReturnStatement(last) && last.expression !== undefined
      && ts.isIdentifier(last.expression) && matches(ast, last.expression, readSpan);
  });
  if (caller?.body === undefined) return null;
  const writes = caller.body.statements.flatMap(statement => ts.isVariableStatement(statement)
    ? [...statement.declarationList.declarations] : []);
  const receiver = writes.filter(item => ts.isIdentifier(item.name) && item.name.text === read.symbolName);
  if (receiver.length !== 1) return null;
  const [declaration] = receiver;
  const expression = declaration!.initializer;
  if (expression === undefined || !ts.isCallExpression(expression) || expression.questionDotToken !== undefined
    || !ts.isIdentifier(expression.expression) || !expression.arguments.every(scalar)) return null;
  const write = observation.sites.find(site => site.kind === "write" && site.declRef === read.declRef
    && site.executionRef === read.executionRef && matches(ast, declaration!.name, offsetSpan(ast, site.span)));
  const call = observation.sites.find(site => site.kind === "call" && site.executionRef === read.executionRef
    && matches(ast, expression, offsetSpan(ast, site.span)));
  if (write === undefined || call === undefined) return null;
  const position = ast.getLineAndCharacterOfPosition(expression.getStart(ast));
  const column = Array.from(text.slice(ast.getPositionOfLineAndCharacter(position.line, 0), expression.getStart(ast))).length + 1;
  return { ast, caller, declaration: declaration!, expression, call, write, read, position: { line: position.line + 1, column } };
}

/** Verify the finite body/effect boundary for a call already confirmed by the call model. */
export function verifyNormalLocalReturn(
  source: NonNullable<ReturnType<typeof observeLocalReturnCall>>, proof: ConfirmedCall, invocationReceiptRef: string,
) {
  const { ast, caller, declaration, expression, call, read } = source;
  if (proof.source.file !== ast.fileName || proof.target.file !== ast.fileName
    || !matches(ast, expression, proof.source) || !matches(ast, caller, proof.callerSpan)) return null;
  const callee = ast.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node)
    && matches(ast, node, proof.targetSpan));
  if (callee?.body === undefined || callee.name === undefined || !matches(ast, callee.name, proof.target)
    || callee.name.text !== proof.target.name
    || callee.asteriskToken !== undefined || callee.modifiers?.some(mod => mod.kind === ts.SyntaxKind.AsyncKeyword)
    || callee.parameters.length !== expression.arguments.length || callee.parameters.some(param =>
      !ts.isIdentifier(param.name) || param.name.text === "this" || param.initializer !== undefined
      || param.dotDotDotToken !== undefined || param.questionToken !== undefined)) return null;
  const bound = new Set<string>();
  for (const param of callee.parameters) {
    if (bound.has(param.name.getText(ast))) return null;
    bound.add(param.name.getText(ast));
  }
  const acceptedCaller = caller.body!.statements.slice(0, -1).every(statement => {
    if (ts.isVariableStatement(statement)) {
      const declarations = statement.declarationList;
      const bindingKind = declarations.flags & ts.NodeFlags.BlockScoped;
      return (bindingKind === ts.NodeFlags.Let || bindingKind === ts.NodeFlags.Const)
        && declarations.declarations.every(item => ts.isIdentifier(item.name)
          && (item === declaration || scalar(item.initializer)));
    }
    const receiverKind = declaration.parent.flags & ts.NodeFlags.BlockScoped;
    return receiverKind === ts.NodeFlags.Let && declaration.getEnd() <= statement.getStart(ast)
      && ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression)
      && ts.isIdentifier(statement.expression.left) && statement.expression.left.text === read.symbolName
      && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && scalar(statement.expression.right);
  });
  if (!acceptedCaller) return null;
  const statement = callee.body.statements.at(-1);
  if (statement === undefined || !ts.isReturnStatement(statement) || statement.expression === undefined) return null;
  const locals = new Set<string>();
  for (const local of callee.body.statements.slice(0, -1)) {
    if (!ts.isVariableStatement(local) || (local.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const) return null;
    for (const variable of local.declarationList.declarations) {
      if (!ts.isIdentifier(variable.name) || !scalar(variable.initializer) || bound.has(variable.name.text)
        || locals.has(variable.name.text)) return null;
      locals.add(variable.name.text);
    }
  }
  const operand = statement.expression;
  if (!scalar(operand) && (!ts.isIdentifier(operand) || !locals.has(operand.text))) return null;
  const completion: ValueFlowLocalCallCompletion = {
    callSiteRef: call.siteRef, executionRef: call.executionRef, callSpan: call.span, invocationReceiptRef,
  };
  return { completion, callee, statement, operand };
}

type LocalReturnSource = NonNullable<ReturnType<typeof observeLocalReturnCall>>;
type NormalReturn = NonNullable<ReturnType<typeof verifyNormalLocalReturn>>;
type Scoring = {
  thresholds: FeatureThresholds;
  tensors: UnifiedTensors;
  sourceReceiptRef: string;
};
type ReturnSite = { owner: ts.FunctionDeclaration; statement: ts.ReturnStatement; count: number };
type ReturnKind = "return_from_fn" | "return_to_call_lhs";
export type ReturnReceiverProjection = "receiver-position.v1" | "receiver-write-kind.v2";
const candidateLimit = 128;

function observeReturnSites(ast: ts.SourceFile): ReturnSite[] {
  return ast.statements.flatMap(owner => {
    if (!ts.isFunctionDeclaration(owner) || owner.body === undefined) return [];
    const returns: ts.ReturnStatement[] = [];
    function visit(node: ts.Node) {
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
      if (ts.isReturnStatement(node)) returns.push(node);
      ts.forEachChild(node, visit);
    }
    ts.forEachChild(owner.body, visit);
    return returns.filter(statement => statement.expression !== undefined)
      .map(statement => ({ owner, statement, count: returns.length }));
  });
}

function scoreRelation(
  source: LocalReturnSource, scoring: Scoring, kind: ReturnKind, site: ReturnSite,
  operand: ts.Expression, sinkRef: string, sameCallee: boolean | null, positions: readonly [number, number],
  invocationReceiptRef: string, precedingRelationRef: string,
  receiverWriteKind?: ValueFlowRawSite["writeKind"],
) {
  const { ast } = source;
  const owner = nodeSpan(ast, site.owner);
  const statement = nodeSpan(ast, site.statement);
  const operandSpan = nodeSpan(ast, operand);
  const reference = (role: string, span: OffsetSpan) => `${role}:${span.offset}:${span.endOffset}`;
  const returnRef = reference("return", statement);
  const fromOperand = kind === "return_from_fn";
  const sourceRef = fromOperand ? reference("operand", operandSpan) : returnRef;
  const relationRef = `${kind}:${sourceRef}->${sinkRef}`;
  const evidenceRefs = [scoring.sourceReceiptRef, invocationReceiptRef, precedingRelationRef];
  const known = <T>(value: T) => ({ state: "known" as const, value, evidenceRefs });
  const roles = known({ roleIndex: fromOperand ? 4 : 3, ordinalIndex: 0 });
  const context = relationStepContext({
    sampleId: relationRef, stepId: relationRef, requestId: scoring.sourceReceiptRef, sourceGroup: "local-return-origin",
    language: isPlainJavaScriptSourceName(ast.fileName) ? "js" : "ts", semanticStratum: "value_flow", partition: "runtime",
    derivationFamily: "local-return-origin", adapterRef: "tsjs.local-return-origin",
    entryFile: ast.fileName, targetRef: relationRef, pendingRelationRef: relationRef, evidenceRefs,
    observedFacts: [sourceRef, sinkRef, kind], failureMode: null,
    relationshipProjection: {
      relationKind: known(kind), sourceSiteRef: known(sourceRef), sinkSiteRef: known(sinkRef),
      sourceRoleAndOrdinal: roles, sinkRoleAndOrdinal: roles,
      orderFlowAndCoverage: known({ orderFlowIndex: 7, coverageIndex: 3 }),
      bindingResolution: known(fromOperand ? "not_applicable" : sameCallee ? "same_callee" : "different_callee"),
      evidenceRefs,
    },
  });
  const judges = context.candidateGroup.candidates.filter(item => item.optionSemantics.startsWith("judge="));
  const encoded = encodeUnifiedCandidateGroup({ ...context,
    candidateGroup: { ...context.candidateGroup, candidates: judges, count: judges.length } }, scoring.thresholds);
  const asyncOrGenerator = site.owner.asteriskToken !== undefined
    || site.owner.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) === true;
  const slots = [
    Number(site.statement.parent === site.owner.body), Math.min(2, site.count) / 2,
    fromOperand ? ts.isIdentifier(operand) ? 1 : scalar(operand) ? 0.5 : 0
      : Number(scalar(operand) || ts.isIdentifier(operand)),
    Number(asyncOrGenerator), ...positions,
  ];
  if (fromOperand) {
    slots.push(ts.isReturnStatement(operand.parent) ? 1 : ts.isVariableDeclaration(operand.parent) ? 0.5 : 0);
  } else if (receiverWriteKind !== undefined) {
    slots.push(receiverWriteKind === "declaration" ? 0.5 : receiverWriteKind === "assignment" ? 1 : -1);
  }
  const inputs = encoded.map(({ candidateRef, vector, missingMode }, index) => {
    const remainingMissing = missingMode.filter(item => item.slotIndex < 45 || item.slotIndex >= 45 + slots.length);
    if (receiverWriteKind === null) {
      remainingMissing.push({ slotIndex: 51, block: "G6", fieldRef: "x[51].receiverWriteKind", reason: "observation_failed", fill: -1 });
    }
    return { candidateRef, option: judges[index]!.optionSemantics,
      vector: vector.map((value, slot) => slots[slot - 45] ?? value), missingMode: remainingMissing };
  });
  const scores = inputs.map(({ candidateRef, option, vector }) => ({ candidateRef, option, score: forwardUnifiedScore(vector, scoring.tensors) }));
  if (scores.some(item => !Number.isFinite(item.score))) throw new TypeError("nonfinite local return score");
  const [first, second] = [...scores].sort((a, b) => b.score - a.score);
  const selected = first!.score > second!.score ? first! : null;
  return { relationRef, kind, inputs, scores, selected, evidence: {
    file: ast.fileName, owner, statement, operand: operandSpan, invocationReceiptRef, precedingRelationRef,
    sourceReceiptRef: scoring.sourceReceiptRef,
  } };
}

function verifyJudgment(selected: string | undefined, pairMatches: boolean) {
  const accepted = selected === (pairMatches ? "judge=true" : "judge=false");
  return { accepted, reason: accepted ? "return_proposal_verified" : selected === undefined
    ? "model_score_tie" : selected === "judge=unknown" ? "open_unknown" : "return_proposal_contradicted" };
}

export function scoreLocalReturnReceivers(
  source: LocalReturnSource, normal: NormalReturn, observation: ValueFlowRawObservation,
  reachingRelationRef: string, scoring: Scoring, projection: ReturnReceiverProjection = "receiver-position.v1",
) {
  const { ast, declaration, expression, write, read } = source;
  const sites = observeReturnSites(ast);
  const readsAt = offsetSpan(ast, read.span).offset;
  const writes = observation.sites.filter(candidate => candidate.kind === "write"
    && candidate.declRef === read.declRef && candidate.executionRef === read.executionRef
    && offsetSpan(ast, candidate.orderSpan).endOffset <= readsAt);
  if (sites.length * writes.length > candidateLimit) return { reason: "return_candidate_truncated", decisions: [], selectedSite: null };
  let selectedSite: { site: ReturnSite; relationRef: string } | null = null;
  const decisions = [];
  const invocation = nodeSpan(ast, expression);
  const receivingDeclaration = nodeSpan(ast, declaration);
  for (const site of sites) {
    for (const candidate of writes) {
      const receiver = offsetSpan(ast, candidate.span);
      const result = scoreRelation(source, scoring, "return_to_call_lhs", site, site.statement.expression!, candidate.siteRef,
        site.owner === normal.callee, [receiver.offset / ast.end, invocation.offset / ast.end],
        normal.completion.invocationReceiptRef, reachingRelationRef,
        projection === "receiver-write-kind.v2" ? candidate.writeKind : undefined);
      const matchingReceiver = candidate.siteRef === write.siteRef && candidate.executionRef === normal.completion.executionRef
        && matches(ast, declaration.name, receiver) && declaration.initializer === expression
        && candidate.declRef === write.declRef;
      const verification = verifyJudgment(result.selected?.option,
        matchingReceiver && site.owner === normal.callee && site.statement === normal.statement);
      if (verification.accepted && result.selected?.option === "judge=true") selectedSite = { site, relationRef: result.relationRef };
      decisions.push({ ...result, verification, evidence: { ...result.evidence, invocation, receiver,
        declaration: receivingDeclaration, write: candidate, read } });
    }
  }
  const covered = decisions.length > 0 && decisions.every(item => item.verification.accepted);
  return { reason: covered && selectedSite !== null ? null : "return_receivers_unresolved", decisions, selectedSite };
}

export function scoreLocalReturnOperands(
  source: LocalReturnSource, normal: NormalReturn, selection: { site: ReturnSite; relationRef: string }, scoring: Scoring,
) {
  const { ast } = source;
  const { site, relationRef } = selection;
  const operands = site.owner.body!.statements.flatMap(statement => {
    if (ts.isReturnStatement(statement) && statement.expression !== undefined) return [statement.expression];
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap(declaration =>
        declaration.initializer === undefined ? [] : [declaration.initializer]);
    }
    return [];
  });
  if (operands.length > candidateLimit) return { reason: "return_candidate_truncated", decisions: [] };
  const owner = nodeSpan(ast, site.owner);
  const statement = nodeSpan(ast, site.statement);
  const width = owner.endOffset - owner.offset;
  const sinkRef = `return:${statement.offset}:${statement.endOffset}`;
  const decisions = operands.map(operand => {
    const result = scoreRelation(source, scoring, "return_from_fn", site, operand, sinkRef, null,
      [(operand.getStart(ast) - owner.offset) / width, (statement.offset - owner.offset) / width],
      normal.completion.invocationReceiptRef, relationRef);
    const verification = verifyJudgment(result.selected?.option,
      site.owner === normal.callee && site.statement === normal.statement && site.statement.expression === operand && operand === normal.operand);
    return { ...result, verification };
  });
  const covered = decisions.length > 0 && decisions.every(item => item.verification.accepted)
    && decisions.some(item => item.selected?.option === "judge=true");
  return { reason: covered ? null : "return_operands_unresolved", decisions };
}
