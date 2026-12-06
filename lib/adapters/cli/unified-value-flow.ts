// Dedicated, observation-first consumer for the approved single-file experiment.
// This is also the sole source-to-runtime preparation path for converters.
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { Script } from "node:vm";
import { readSourceWithinLimit } from "./source-path.js";
import { isPlainJavaScriptSourceName, isPlainTsJsImplementationName } from "../../filters/tsjs-symbol-table-policy.js";
import {
  observeValueFlowSource, enumerateValueFlowCandidates, prepareValueFlowRelationshipContext,
  VALUE_FLOW_EXPERIMENT_ID,
  type ValueFlowLocalCallCompletion, type ValueFlowSpan, type ValueFlowRawObservation, type ValueFlowRawSite, type ValueFlowRelationshipCandidate,
} from "../../training/value-flow-relationship-adapter.js";
import { encodeUnifiedCandidateGroup, UNIFIED_ENCODER_VERSION, type FeatureThresholds } from "../../training/unified-encoder.js";
import { forwardUnifiedScore, type UnifiedTensors } from "../../training/unified-forward.js";
import { loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, UnifiedModelPackageError } from "../../training/unified-model-package.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile } from "../../training/unified-thresholds.js";
import {
  encodeValueFlowBranchGroup, isValueFlowBranchEncoder, valueFlowBranchModelId, type ValueFlowBranchEncoderVersion,
  VALUE_FLOW_SINGLE_SOURCE_ENCODER_VERSION, isValueFlowLocalParameterEncoder,
  VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION,
  VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION, VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION,
} from "../../training/value-flow-branch-encoder.js";

export { VALUE_FLOW_EXPERIMENT_ID };
export {
  VALUE_FLOW_BRANCH_ENCODER_VERSION, VALUE_FLOW_BRANCH_EXPERIMENT_ID,
  VALUE_FLOW_MIRRORED_ENCODER_VERSION, VALUE_FLOW_MIRRORED_EXPERIMENT_ID,
  VALUE_FLOW_SINGLE_SOURCE_ENCODER_VERSION, VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID,
} from "../../training/value-flow-branch-encoder.js";
export interface UnifiedValueFlowRequest {
  readonly repoRoot: string;
  readonly anchorFile: string;
  readonly anchorSymbol: string;
  readonly anchorLine?: number;
  readonly anchorColumn?: number;
  readonly scopePaths: readonly string[];
  readonly direction: "origin" | "sink";
  readonly maxDepth: 1;
  readonly resultMode: "all";
  readonly satisfactionThreshold: 100;
  readonly maxSourceBytes?: number;
  readonly maxCandidates?: number;
}
type RetainedValueSource = {
  source: Buffer; lexical: string; file: string; scopePaths: readonly string[]; root: string; limit: number;
};
type ObserveLocalCompletion = (sourceText: string, anchor: ValueFlowRawSite, observation: ValueFlowRawObservation) =>
  Promise<ValueFlowLocalCallCompletion | undefined>;
function inside(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}
function endsBefore(a: ValueFlowSpan, b: ValueFlowSpan): boolean {
  return a.endLine < b.startLine || (a.endLine === b.startLine && a.endColumn <= b.startColumn);
}
function endsAfter(a: ValueFlowSpan, b: ValueFlowSpan): boolean {
  return a.endLine > b.endLine || (a.endLine === b.endLine && a.endColumn > b.endColumn);
}
function effectFollowsWrite(effect: NonNullable<ValueFlowRawObservation["implicitEffects"]>[number], write: ValueFlowRawSite): boolean {
  return endsAfter(effect.span, write.orderSpan) || (effect.afterInitializer === true && write.writeKind !== "declaration"
    && effect.span.endLine === write.orderSpan.endLine && effect.span.endColumn === write.orderSpan.endColumn);
}
function contains(a: ValueFlowSpan | null, b: ValueFlowSpan): boolean {
  if (a === null) return false;
  const beginsInside = a.startLine < b.startLine || (a.startLine === b.startLine && a.startColumn <= b.startColumn);
  const endsInside = b.endLine < a.endLine || (b.endLine === a.endLine && b.endColumn <= a.endColumn);
  return beginsInside && endsInside;
}
function rejected(reason: string) { return { status: "rejected" as const, reasons: [reason], groups: [] }; }
const sourceDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function checkJavaScriptSyntax(text: string, moduleOnly: boolean): { reason: string; diagnostic: string } | null {
  if (!moduleOnly) {
    try {
      new Script(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return { reason: "javascript_script_syntax_rejected", diagnostic: error.message };
    }
  }
  const check = spawnSync(process.execPath, ["--check", "--input-type=module"], {
    input: text, encoding: "utf8", timeout: 5000, env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (check.error) return { reason: "javascript_syntax_check_unavailable", diagnostic: check.error.message };
  return check.status === 0 ? null
    : { reason: "javascript_module_syntax_rejected", diagnostic: check.stderr.trim() || String(check.signal) };
}

function readContextIssue(observation: ValueFlowRawObservation, anchor: ValueFlowRawSite) {
  if (anchor.insideLoop) return "control_flow_out_of_slice";
  if (anchor.conditionalKinds.includes("expression_branch")) return "conditional_expression_out_of_slice";
  if (anchor.conditionalKinds.length > 0) return "branch_sink_out_of_slice";
  const controls = observation.controlRecords.filter(record => record.executionRef === anchor.executionRef && endsBefore(record.conditionSpan, anchor.span));
  if (controls.some(record => record.kind !== "if") || controls.length > 1) return "control_flow_out_of_slice";
  if (controls.length > 0 && observation.usesArguments === true) return "javascript_arguments_alias_unresolved";
  if (observation.unsupportedSyntaxRecords.some(record => record.executionRef === anchor.executionRef
    && (endsBefore(record.span, anchor.span)
      || (["try", "switch", "with", "external_execution"].includes(record.kind) && contains(record.span, anchor.span))))) {
    return "control_flow_out_of_slice";
  }
  for (const branch of controls) {
    const parameter = branch.conditionParameterRef;
    const parameterSites = observation.sites.filter(site => site.declRef === parameter);
    // Both arms remain feasible only for an observed direct input without a
    // prior assignment or an untracked closure write.
    if (parameter === null
      || !parameterSites.some(site => site.kind === "param" && site.executionRef === branch.executionRef)
      || parameterSites.some(site => site.kind === "write"
        && (site.executionRef !== branch.executionRef || !endsBefore(branch.conditionSpan, site.span)))) {
      return "branch_condition_out_of_slice";
    }
  }
  return null;
}

function forwardCoverageGaps(observation: ValueFlowRawObservation, write: ValueFlowRawSite) {
  const afterWrite = (span: ValueFlowSpan) => endsAfter(span, write.orderSpan);
  const sameExecution = (item: { executionRef: string }) => item.executionRef === write.executionRef;
  const executionSites = observation.sites.filter(sameExecution);
  return [
    ...observation.unsupportedSyntaxRecords.filter(record => sameExecution(record) && afterWrite(record.span)
      && (record.abruptKind !== "return" || executionSites.some(site => endsBefore(record.span, site.span))))
      .map(record => ({ reason: record.kind, span: record.span, executionRef: record.executionRef })),
    ...observation.controlRecords.filter(record => sameExecution(record) && record.kind === "loop"
      && afterWrite(record.trueBranchSpan ?? record.conditionSpan))
      .map(record => ({ reason: "loop", span: record.conditionSpan, bodySpan: record.trueBranchSpan, executionRef: record.executionRef })),
    ...observation.sites.filter(site => !sameExecution(site) && site.declRef === write.declRef
      && (site.kind === "read" || site.kind === "write"))
      .map(site => ({ reason: "cross_execution_capture", siteRef: site.siteRef, span: site.span, executionRef: site.executionRef })),
    ...observation.unsupportedSyntaxRecords.filter(record => !sameExecution(record) && write.declRef !== null
      && record.touchedBindings?.includes(write.declRef))
      .map(record => ({ reason: "cross_execution_unmodeled_effect", kind: record.kind, span: record.span, executionRef: record.executionRef })),
    ...observation.sites.filter(site => site.kind === "call"
      && (sameExecution(site) ? afterWrite(site.span) : site.calleeName === "eval"))
      .map(site => ({ reason: "unmodeled_call_effect", siteRef: site.siteRef, span: site.span, executionRef: site.executionRef })),
    ...(observation.implicitEffects ?? []).filter(effect => sameExecution(effect) && effectFollowsWrite(effect, write))
      .map(effect => ({ reason: "unmodeled_implicit_effect", span: effect.span, executionRef: effect.executionRef })),
  ];
}

export async function prepareUnifiedValueFlow(
  request: UnifiedValueFlowRequest, thresholds?: FeatureThresholds,
  encoderVersion: typeof UNIFIED_ENCODER_VERSION | ValueFlowBranchEncoderVersion = UNIFIED_ENCODER_VERSION,
  observeLocalCompletion?: ObserveLocalCompletion,
) {
  const forward = request.direction === "sink";
  if ((!forward && request.direction !== "origin") || request.maxDepth !== 1 || request.resultMode !== "all"
    || request.satisfactionThreshold !== 100) return rejected("request_out_of_slice");
  const singleSource = encoderVersion === VALUE_FLOW_SINGLE_SOURCE_ENCODER_VERSION
    || isValueFlowLocalParameterEncoder(encoderVersion);
  if (forward && !singleSource) return rejected("direction_out_of_slice");
  const javaScript = isPlainJavaScriptSourceName(request.anchorFile);
  if (!isPlainTsJsImplementationName(request.anchorFile) || (javaScript && !singleSource)) {
    return rejected("language_out_of_slice");
  }
  if (isAbsolute(request.anchorFile) || request.scopePaths.length === 0 || request.scopePaths.some(isAbsolute)) return rejected("scope_out_of_slice");
  const root = await realpath(request.repoRoot);
  const lexical = resolve(root, request.anchorFile);
  if (!inside(root, lexical)) return rejected("scope_out_of_slice");
  const file = await realpath(lexical);
  if (!inside(root, file)) return rejected("scope_out_of_slice");
  const scopes = await Promise.all(request.scopePaths.map(path => realpath(resolve(root, path))));
  if (scopes.some(scope => !inside(root, scope)) || !scopes.some(scope => inside(scope, file))) return rejected("scope_out_of_slice");
  const limit = request.maxSourceBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("maxSourceBytes must be a positive integer");
  if ((await stat(file)).size > limit) return { status: "incomplete" as const, reasons: ["source_truncated"], groups: [] };
  const retain = forward || observeLocalCompletion !== undefined;
  const source = retain ? await readSourceWithinLimit(file, limit) : await readFile(file);
  if (source === null || source.byteLength > limit) return { status: "incomplete" as const, reasons: ["source_truncated"], groups: [] };
  const readReceipt = { file, bytes: source.byteLength, coverage: "complete" as const };
  let sourceText: string;
  try {
    sourceText = sourceDecoder.decode(source);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { status: "failed" as const, reasons: ["source_encoding_invalid"], readReceipt, groups: [] };
  }
  if (javaScript) {
    const syntax = checkJavaScriptSyntax(sourceText, request.anchorFile.endsWith(".mjs"));
    if (syntax !== null) return { status: "failed" as const, reasons: [syntax.reason],
      diagnostic: syntax.diagnostic, readReceipt, groups: [] };
  }
  const observation = observeValueFlowSource({ relPath: request.anchorFile, sourceText, javaScript });
  if (observation.parseError !== null) return { status: "failed" as const, reasons: [observation.parseError], readReceipt, observation, groups: [] };
  const rejectObserved = (reason: string) => ({ ...rejected(reason), readReceipt, observation });
  const anchorKind = forward ? "write" : "read";
  let anchorColumn = request.anchorColumn;
  if (observeLocalCompletion !== undefined && request.anchorLine !== undefined && anchorColumn !== undefined) {
    const line = sourceText.split(/\r\n|[\r\n\u2028\u2029]/u)[request.anchorLine - 1];
    const characters = line === undefined ? [] : Array.from(line);
    if (anchorColumn > characters.length) return rejectObserved("anchor_not_found");
    anchorColumn = characters.slice(0, anchorColumn - 1).join("").length + 1;
  }
  const anchors = observation.sites.filter(site => site.kind === anchorKind && site.symbolName === request.anchorSymbol
    && (request.anchorLine === undefined || site.span.startLine === request.anchorLine)
    && (anchorColumn === undefined || site.span.startColumn === anchorColumn));
  if (anchors.length !== 1) return rejectObserved(anchors.length === 0 ? "anchor_not_found" : "anchor_ambiguous");
  const anchor = anchors[0]!;
  if (anchor.declRef === null) return rejectObserved("anchor_binding_unresolved");
  if (anchor.insideLoop) return rejectObserved("control_flow_out_of_slice");
  if (!forward && anchor.conditionalKinds.length > 0) {
    return rejectObserved(anchor.conditionalKinds.includes("expression_branch")
      ? "conditional_expression_out_of_slice" : "branch_sink_out_of_slice");
  }
  if (observation.sites.some(site => site.kind === "param" && site.declRef === anchor.declRef)) return rejectObserved("parameter_origin_out_of_slice");
  if (!forward && observation.sites.some(site => site.kind === "write" && site.declRef === anchor.declRef
    && site.executionRef !== anchor.executionRef)) return rejectObserved("captured_write_out_of_slice");
  if (!forward) {
    const issue = readContextIssue(observation, anchor);
    if (issue === "branch_condition_out_of_slice" || issue === "javascript_arguments_alias_unresolved") {
      return { status: "incomplete" as const, reasons: [issue], readReceipt, observation, groups: [], coverage: "partial" as const };
    }
    if (issue !== null) return rejectObserved(issue);
  }
  const candidates = enumerateValueFlowCandidates(observation, { direction: request.direction, siteRef: anchor.siteRef });
  // No completed initializer means this slice cannot prove a complete empty set.
  if (!forward && !observation.sites.some(site => site.kind === "write" && site.declRef === anchor.declRef && site.executionRef === anchor.executionRef)) return rejectObserved("origin_not_modeled");
  const max = request.maxCandidates ?? 10000;
  if (!Number.isSafeInteger(max) || max < 0) throw new TypeError("maxCandidates must be a nonnegative integer");
  const completedCall = !forward && candidates.length > 0 && candidates.length <= max
    ? await observeLocalCompletion?.(sourceText, anchor, observation) : undefined;
  const groups = candidates.slice(0, max).map(candidate => {
    const prepared = prepareValueFlowRelationshipContext(candidate, observation, completedCall);
    const sink = observation.sites.find(site => site.siteRef === candidate.sink.siteRef)!;
    const write = observation.sites.find(site => site.siteRef === candidate.source.siteRef)!;
    const unresolvedEffect = observation.implicitEffects?.find(effect => effect.executionRef === sink.executionRef
      && effectFollowsWrite(effect, write) && endsBefore(effect.span, sink.span));
    if (unresolvedEffect !== undefined) {
      return { candidate, ...prepared, encoded: [],
        contextIssue: { reason: "unmodeled_implicit_effect", span: unresolvedEffect.span, siteRef: sink.siteRef } };
    }
    if (forward) {
      const issue = readContextIssue(observation, sink);
      if (issue !== null) return { candidate, ...prepared, encoded: [], contextIssue: { reason: issue, span: sink.span, siteRef: sink.siteRef } };
    }
    if (isValueFlowBranchEncoder(encoderVersion) && prepared.admission.status !== "eligible") {
      return { candidate, ...prepared, encoded: [] };
    }
    const encoded = encodeUnifiedCandidateGroup(prepared.context, thresholds);
    return { candidate, ...prepared, encoded: isValueFlowBranchEncoder(encoderVersion)
      ? encodeValueFlowBranchGroup(candidate, observation, encoded, encoderVersion) : encoded };
  });
  const reasons = groups.flatMap(group => "contextIssue" in group && group.contextIssue !== undefined
    ? [...group.admission.reasons, group.contextIssue.reason] : group.admission.reasons);
  const openObligations = forward ? [
    ...forwardCoverageGaps(observation, anchor),
    ...groups.flatMap(group => {
      if ("contextIssue" in group && group.contextIssue !== undefined) return [group.contextIssue];
      if (group.admission.status === "eligible") return [];
      const sink = observation.sites.find(site => site.siteRef === group.candidate.sink.siteRef)!;
      return [{ reason: group.admission.reasons.join(","), span: sink.span, siteRef: sink.siteRef }];
    }),
  ] : [];
  if (forward) {
    if (groups.every(group => group.encoded.length === 0)) reasons.push("empty_scope_unverified");
    if (openObligations.length > 0) reasons.push("forward_coverage_incomplete");
  } else if (candidates.length === 0) reasons.push("origin_enumeration_unverified");
  if (candidates.length > max) reasons.push("candidate_truncated");
  return { status: reasons.length === 0 ? "prepared" as const : "incomplete" as const,
    reasons, readReceipt, observation, anchor, groups, candidateCount: candidates.length, encoderVersion,
    ...(forward ? { openObligations } : {}),
    ...(retain ? { retainedSource: { source, lexical, file, scopePaths: request.scopePaths, root, limit } } : {}),
    coverage: candidates.length > 0 && candidates.length <= max && (!forward || reasons.length === 0)
      ? "complete" as const : "partial" as const };
}

// Only invoked after selection. Never supplies student features or replaces a prediction.
export function verifySelectedReachingDefinition(observation: ValueFlowRawObservation, candidate: ValueFlowRelationshipCandidate, selected: string) {
  const source = observation.sites.find(site => site.siteRef === candidate.source.siteRef)!;
  const sink = observation.sites.find(site => site.siteRef === candidate.sink.siteRef)!;
  const writes = observation.sites.filter(site => site.kind === "write" && site.declRef === source.declRef
    && site.executionRef === sink.executionRef && endsBefore(source.orderSpan, site.span) && endsBefore(site.orderSpan, sink.span));
  const controls = observation.controlRecords.filter(record => record.kind === "if"
    && record.executionRef === sink.executionRef && endsBefore(record.conditionSpan, sink.span));
  let killed = writes.some(site => site.conditionalKinds.length === 0);
  for (const branch of controls) {
    if (contains(branch.trueBranchSpan, source.span)) killed ||= writes.some(site => contains(branch.trueBranchSpan, site.span));
    else if (contains(branch.falseBranchSpan, source.span)) killed ||= writes.some(site => contains(branch.falseBranchSpan, site.span));
    else killed ||= writes.some(site => contains(branch.trueBranchSpan, site.span)) && writes.some(site => contains(branch.falseBranchSpan, site.span));
  }
  const accepted = selected === (killed ? "judge=false" : "judge=true");
  return { accepted, reason: accepted ? "local_proposal_verified" : selected === "judge=unknown" ? "open_unknown" : "local_proposal_contradicted",
    source, sink, interveningWrites: writes, controls,
    provenancePrecision: controls.length > 0 ? "may_branch_disjunction" : "exact_unconditional" };
}

export async function recheckRetainedValueFlowSource(retained: RetainedValueSource) {
  const { source, lexical, file, scopePaths, root, limit } = retained;
  try {
    const currentFile = await realpath(lexical);
    const currentScopes = await Promise.all(scopePaths.map(scope => realpath(resolve(root, scope))));
    const inScope = currentScopes.every(scope => inside(root, scope)) && currentScopes.some(scope => inside(scope, currentFile));
    const current = currentFile === file && inScope ? await readSourceWithinLimit(currentFile, limit) : null;
    return current?.equals(source) ? { status: "current" as const } : { status: "changed" as const, reason: "source_snapshot_changed" };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { status: "unavailable" as const, reason: error.message };
  }
}

export async function runUnifiedValueFlow(request: UnifiedValueFlowRequest, packagePath: string, consumer?: {
  retain(source: RetainedValueSource, inference: { tensors: UnifiedTensors; thresholds: FeatureThresholds; encoderVersion: string }): void;
  observeLocalCompletion?: ObserveLocalCompletion;
}) {
  const resource = await loadUnifiedModelPackageFromFile(packagePath);
  const pkg = resource.package;
  if (pkg.encoderVersion === VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "property origin package requires --property-origin");
  }
  const encoderVersion = isValueFlowBranchEncoder(pkg.encoderVersion) && pkg.modelId === valueFlowBranchModelId(pkg.encoderVersion)
    ? pkg.encoderVersion
    : pkg.encoderVersion === UNIFIED_ENCODER_VERSION && pkg.modelId === VALUE_FLOW_EXPERIMENT_ID ? UNIFIED_ENCODER_VERSION : null;
  if (pkg.route.domain !== "tsjs" || pkg.route.decisionKind !== "R" || encoderVersion === null
    || pkg.calibration !== "uncalibrated" || pkg.adoption !== "not_applied") {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "dedicated value-flow experiment package required");
  }
  const baseEncoder = encoderVersion === VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION
    ? VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION : encoderVersion;
  if (consumer !== undefined && !isValueFlowLocalParameterEncoder(baseEncoder)) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, consumer.observeLocalCompletion === undefined
      ? "depth two requires the local parameter model package" : "local call return requires a compatible value-flow model package");
  }
  const thresholds = await loadFeatureThresholdsFromFile(resource.resolvedResources.thresholdsPath);
  await loadMissingModeTableFromFile(resource.resolvedResources.missingModeTablePath);
  if (thresholds.route !== "tsjs/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "value-flow thresholds use another route");
  const binding = resource.bind();
  const model = { packageRef: binding.packageRef, modelId: binding.modelId, version: binding.version, route: binding.route, encoderVersion };
  const preparation = await prepareUnifiedValueFlow(request, thresholds, baseEncoder, consumer?.observeLocalCompletion);
  if (!("anchor" in preparation)) return { ...preparation, model, decisions: [], achieved: false };
  const { retainedSource, ...prepared } = preparation;
  if (retainedSource !== undefined) {
    consumer?.retain(retainedSource, { tensors: binding.tensors, thresholds, encoderVersion: baseEncoder });
  }
  if (prepared.status !== "prepared" && (retainedSource === undefined || prepared.groups.every(group => group.encoded.length === 0))) {
    return { ...prepared, model, decisions: [], achieved: false };
  }
  const decisions = prepared.groups.filter(group => group.encoded.length > 0).map(group => {
    const scores = group.encoded.map((encoded, index) => ({
      candidateRef: encoded.candidateRef, option: group.context.candidateGroup.candidates[index]!.optionSemantics,
      score: forwardUnifiedScore(encoded.vector, binding.tensors),
    }));
    if (scores.some(item => !Number.isFinite(item.score))) throw new TypeError("nonfinite value-flow score");
    const ordered = [...scores].sort((a, b) => b.score - a.score);
    const selected = ordered[0]!.score > ordered[1]!.score ? ordered[0]! : null;
    return { relationRef: group.candidate.candidateRef, source: group.candidate.source, sink: group.candidate.sink,
      scores, selected,
      verification: selected === null
        ? { accepted: false, reason: "model_score_tie" as const }
        : verifySelectedReachingDefinition(prepared.observation, group.candidate, selected.option) };
  });
  let freshness: { status: "current" | "changed" | "unavailable"; reason?: string } | undefined;
  if (retainedSource !== undefined) {
    freshness = await recheckRetainedValueFlowSource(retainedSource);
    if (freshness.status !== "current") {
      return { ...prepared, status: "incomplete" as const, coverage: "partial" as const, achieved: false,
        reasons: [...prepared.reasons, "source_snapshot_unconfirmed"], model, decisions, freshness };
    }
  }
  const achieved = prepared.status === "prepared" && decisions.every(item => item.verification.accepted);
  return { ...prepared, status: achieved ? "achieved" : "incomplete", achieved, satisfaction: achieved ? 100 : null,
    model, decisions, ...(freshness === undefined ? {} : { freshness }) };
}
