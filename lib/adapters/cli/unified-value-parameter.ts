import ts from "typescript";
import { isDeepStrictEqual } from "node:util";
import {
  enumerateValueFlowParameterCandidates, prepareValueFlowRelationshipContext,
  type ValueFlowRawObservation, type ValueFlowRawSite, type ValueFlowSpan,
} from "../../training/value-flow-relationship-adapter.js";
import { encodeUnifiedCandidateGroup, type FeatureThresholds } from "../../training/unified-encoder.js";
import { forwardUnifiedScore, type UnifiedTensors } from "../../training/unified-forward.js";
import { VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION } from "../../training/value-flow-branch-encoder.js";

function sourceSpan(source: ts.SourceFile, node: ts.Node): ValueFlowSpan {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source));
  const end = source.getLineAndCharacterOfPosition(node.end);
  return { startLine: start.line + 1, startColumn: start.character + 1, endLine: end.line + 1, endColumn: end.character + 1 };
}

export function observeLocalParameterCall(text: string, file: string, read: ValueFlowRawSite, observation: ValueFlowRawObservation) {
  const argument = observation.sites.find(site => site.kind === "call_arg" && site.executionRef === read.executionRef
    && isDeepStrictEqual(site.span, read.span));
  if (!argument) return null;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".js") ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const start = source.getPositionOfLineAndCharacter(read.span.startLine - 1, read.span.startColumn - 1);
  function find(node: ts.Node): ts.CallExpression | undefined {
    if (node.pos > start || node.end <= start) return undefined;
    if (ts.isCallExpression(node) && node.arguments.some(item =>
      ts.isIdentifier(item) && item.getStart(source) === start && isDeepStrictEqual(sourceSpan(source, item), read.span))) return node;
    return ts.forEachChild(node, find);
  }
  const call = find(source);
  if (call === undefined) return { reason: "argument_call_span_unconfirmed" as const };
  const argumentNode = argument.ordinalIndex === null ? undefined : call.arguments[argument.ordinalIndex];
  if (call.questionDotToken !== undefined || !ts.isIdentifier(call.expression) || call.arguments.length < 1
    || call.arguments.length > 2 || call.arguments.some(ts.isSpreadElement) || argumentNode === undefined
    || !isDeepStrictEqual(sourceSpan(source, argumentNode), read.span)
    || argument.positionalArity !== call.arguments.length) return { reason: "argument_shape_out_of_slice" as const };
  const callSite = observation.sites.find(site => site.kind === "call" && site.executionRef === read.executionRef
    && isDeepStrictEqual(site.span, sourceSpan(source, call)));
  if (callSite === undefined) return { reason: "argument_call_span_unconfirmed" as const };
  const offset = call.getStart(source);
  const at = source.getLineAndCharacterOfPosition(offset);
  const column = Array.from(text.slice(source.getLineStarts()[at.line], offset)).length + 1;
  return { reason: null, argument, source, call, callSite, position: { line: at.line + 1, column } };
}

type ObservedCall = Extract<NonNullable<ReturnType<typeof observeLocalParameterCall>>, { reason: null }>;
type VerifiedCall = {
  readonly source: { file: string; offset: number; endOffset: number };
  readonly targetSpan: { file: string; offset: number; endOffset: number };
  readonly target: { file: string; name: string; offset: number; endOffset: number };
};

export function scoreLocalValueParameters(input: {
  callObservation: ObservedCall; observation: ValueFlowRawObservation; callProof: VerifiedCall;
  tensors: UnifiedTensors; thresholds: FeatureThresholds; encoderVersion: string;
}) {
  const { callObservation: { argument, source, call }, callProof, observation, tensors, thresholds, encoderVersion } = input;
  const file = observation.relPath;
  const { source: callLocation, targetSpan, target } = callProof;
  const reject = (reason: string) => ({ reason, decisions: [] });
  if (callLocation.file !== file || callLocation.offset !== call.getStart(source) || callLocation.endOffset !== call.end
    || target.file !== file || targetSpan.file !== file) return reject("call_proof_outside_retained_source");
  const targetFunction = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === target.name
    && node.getStart(source) === targetSpan.offset && node.end === targetSpan.endOffset
    && node.name.getStart(source) === target.offset && node.name.end === target.endOffset);
  const arity = call.arguments.length;
  function parametersFor(fn: ts.FunctionDeclaration) {
    if (fn.body === undefined || fn.name === undefined || fn.asteriskToken !== undefined
      || fn.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)
      || fn.parameters.length !== arity
      || fn.parameters.some(param => !ts.isIdentifier(param.name) || param.name.text === "this"
        || param.initializer !== undefined || param.dotDotDotToken !== undefined || param.questionToken !== undefined)
      || new Set(fn.parameters.map(parameter => parameter.name.getText(source))).size !== arity) return [];
    return fn.parameters.flatMap((parameter, ordinalIndex) => {
      const span = sourceSpan(source, parameter.name);
      return observation.sites.filter(site => site.kind === "param" && site.ordinalIndex === ordinalIndex
        && site.positionalArity === arity && isDeepStrictEqual(site.span, span));
    });
  }
  if (targetFunction === undefined || !ts.isFunctionDeclaration(targetFunction)) return reject("parameter_owner_unconfirmed");
  const boundParameters = parametersFor(targetFunction);
  const owner = boundParameters[0]?.ownerDeclRef;
  if (boundParameters.length !== arity || owner == null || boundParameters.some(parameter => parameter.ownerDeclRef !== owner)) {
    return reject("parameter_shape_out_of_slice");
  }
  const declaredNames = targetFunction.parameters.map(parameter => (parameter.name as ts.Identifier).text);
  if (new Set(declaredNames).size !== arity) return reject("parameter_duplicate_binding");
  function parameterBodyIssue(node: ts.Node): string | undefined {
    if (ts.isIdentifier(node) && node.text === "arguments") return "parameter_arguments_alias_unconfirmed";
    if (ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForStatement(node)
      || ts.isForOfStatement(node) || ts.isForInStatement(node)) return "parameter_control_flow_out_of_slice";
    return ts.forEachChild(node, parameterBodyIssue);
  }
  const bodyIssue = parameterBodyIssue(targetFunction.body!);
  if (bodyIssue !== undefined) return reject(bodyIssue);
  const parametersByBinding = new Map(boundParameters.map(parameter => [parameter.declRef, parameter]));
  const unsupportedUse = observation.sites.some(site => {
    const parameter = parametersByBinding.get(site.declRef);
    return parameter !== undefined && (site.kind === "write" || site.executionRef !== parameter.executionRef);
  }) || observation.controlRecords.some(record => parametersByBinding.has(record.conditionParameterRef))
    || observation.unsupportedSyntaxRecords.some(record => record.touchedBindings?.some(ref => parametersByBinding.has(ref)));
  if (unsupportedUse) return reject("parameter_effect_out_of_slice");
  const candidateParameters = source.statements.flatMap(statement =>
    ts.isFunctionDeclaration(statement) ? parametersFor(statement) : []);
  const admittedArgument = { ...argument, calleeDeclRef: owner };
  const contextObservation = { ...observation,
    sites: observation.sites.map(site => site.siteRef === argument.siteRef ? admittedArgument : site) };
  const candidates = enumerateValueFlowParameterCandidates([admittedArgument], candidateParameters);
  if (candidates.length > 128) return reject("parameter_candidate_limit_reached");
  const decisions = candidates.map((candidate, index) => {
    const parameter = candidateParameters[index]!;
    const prepared = prepareValueFlowRelationshipContext(candidate, contextObservation);
    const original = encodeUnifiedCandidateGroup(prepared.context, thresholds);
    const encoded = encoderVersion === VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION ? original.map(row => {
      const vector = [...row.vector];
      vector[45] = Number(argument.ordinalIndex === 0);
      vector[46] = Number(argument.ordinalIndex === 1);
      vector[47] = Number(parameter.ordinalIndex === 0);
      vector[48] = Number(parameter.ordinalIndex === 1);
      vector[61] = Number(parameter.ownerDeclRef === owner);
      return { ...row, vector, missingMode: row.missingMode.filter(item => ![45, 46, 47, 48, 61].includes(item.slotIndex)) };
    }) : original;
    const scores = encoded.map((item, index) => ({ candidateRef: item.candidateRef,
      option: prepared.context.candidateGroup.candidates[index]!.optionSemantics,
      score: forwardUnifiedScore(item.vector, tensors) }));
    const ordered = scores.slice().sort((left, right) => right.score - left.score);
    const winner = scores.every(item => Number.isFinite(item.score)) && ordered[0]!.score > ordered[1]!.score
      ? ordered[0]! : null;
    // Independently resolve the proposed owner's exact parameter token and ordinal
    // against the admitted compiler call. No replacement edge follows a veto.
    const expectedParameter = targetFunction.parameters[argument.ordinalIndex!]!;
    const selectedPairMatches = isDeepStrictEqual(sourceSpan(source, expectedParameter.name), parameter.span)
      && boundParameters[argument.ordinalIndex!]?.siteRef === parameter.siteRef;
    const accepted = winner?.option === (selectedPairMatches ? "judge=true" : "judge=false");
    return { relationRef: candidate.candidateRef, scores, selected: winner, candidateInputs: encoded,
      verification: { accepted, reason: accepted ? "parameter_proposal_verified" : winner === null
        ? "model_parameter_tie" : winner.option === "judge=unknown" ? "parameter_unknown" : "parameter_model_disagrees",
      argument, parameter, call: callProof } };
  });
  return { reason: decisions.some(decision => !decision.verification.accepted) ? "parameter_candidates_unresolved" : null, decisions };
}
