import { basename, dirname, isAbsolute, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { recheckRetainedValueFlowSource, runUnifiedValueFlow } from "../../dist/adapters/cli/unified-value-flow.js";
import { repoRelative } from "../../dist/adapters/cli/source-path.js";
import { isPlainJavaScriptSourceName, isPlainTsJsImplementationName } from "../../dist/filters/tsjs-symbol-table-policy.js";

const options = new Set([
  "--repo", "--scope", "--language", "--anchor-file", "--anchor-symbol", "--anchor-line", "--anchor-column",
  "--direction", "--max-depth", "--result-mode", "--model-package", "--calls-model-package", "--compact", "--no-log", "--no-model", "--full",
]);

export async function valueFlowWithModel(repoRoot, scopePaths, args) {
  const trace = { backend: "tsjs.reaching-def.unified-64", stoppedAt: "request", scopePaths, decisions: [] };
  const report = { schema: "nnanything.nn-code.model-value-flow.v1", trace };
  const reject = (reasonCode, message) => ({ ...report, status: "rejected", reasonCode, message });
  const packagePath = args.one("--model-package");
  if (!packagePath || args.has("--no-model")) {
    return reject("MODEL_PACKAGE_REQUIRED", "provide a fitted value-flow model package");
  }
  const unsupported = args.keys().find(flag => !options.has(flag));
  if (unsupported) return reject("MODEL_VALUE_FLOW_OPTION_UNSUPPORTED", `unsupported value-flow option ${unsupported}`);
  const anchorFile = args.one("--anchor-file");
  const anchorSymbol = args.one("--anchor-symbol");
  const resultMode = args.one("--result-mode") ?? "all";
  const direction = args.one("--direction") ?? "origin";
  const maxDepth = args.one("--max-depth") ?? "1";
  const parameters = maxDepth === "2";
  const returns = maxDepth === "3";
  const callPackage = args.one("--calls-model-package");
  const language = args.one("--language")?.toLowerCase();
  const javaScript = isPlainJavaScriptSourceName(anchorFile ?? "");
  const languageMatches = language === undefined || language === "tsjs"
    || (javaScript ? language === "js" || language === "javascript" : language === "ts" || language === "typescript");
  if (!anchorFile || !anchorSymbol || resultMode !== "all" || !["origin", "sink"].includes(direction) || !["1", "2", "3"].includes(maxDepth)
    || !languageMatches) {
    return reject("MODEL_VALUE_FLOW_REQUEST_UNSUPPORTED", "provide a matching TypeScript or JavaScript anchor and a supported direction and depth");
  }
  const canonicalAnchor = repoRelative(repoRoot, resolve(repoRoot, anchorFile));
  const canonicalScopes = scopePaths.map(scope => isAbsolute(scope) ? null : repoRelative(repoRoot, resolve(repoRoot, scope)));
  const metadataFiles = canonicalScopes.filter(path => path !== canonicalAnchor);
  const invocationScopeRequired = (parameters || returns) && (!args.has("--scope") || isAbsolute(anchorFile) || canonicalAnchor === null
    || !canonicalScopes.includes(canonicalAnchor) || metadataFiles.some(file => file === null
      || !["tsconfig.json", "jsconfig.json", "package.json"].includes(basename(file))
      || repoRelative(resolve(repoRoot, dirname(file)), resolve(repoRoot, canonicalAnchor)) === null));
  if (parameters && (direction !== "sink" || invocationScopeRequired)) {
    return reject("MODEL_VALUE_PARAMETER_SCOPE_REQUIRED", "depth two requires its anchor file and any explicit ancestor compiler metadata files");
  }
  if (returns && (direction !== "origin" || invocationScopeRequired
    || !isPlainTsJsImplementationName(canonicalAnchor)
    || canonicalScopes.filter(file => file === canonicalAnchor).length !== 1)) {
    return reject("MODEL_VALUE_RETURN_SCOPE_REQUIRED", "depth three origin requires one explicit TS/JS anchor file and optional ancestor compiler metadata");
  }
  if ((parameters || returns) && (!callPackage || args.many("--calls-model-package").length !== 1)) {
    return reject("MODEL_CALLS_PACKAGE_REQUIRED", `provide one calls model package for the depth ${parameters ? "two" : "three"} request`);
  }
  if (!parameters && !returns && callPackage !== undefined) {
    return reject("MODEL_VALUE_FLOW_OPTION_UNSUPPORTED", "the calls model package applies to depth two or three");
  }
  const readPosition = flag => {
    const raw = args.one(flag);
    return raw === undefined ? undefined : /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
  };
  const anchorLine = readPosition("--anchor-line");
  const anchorColumn = readPosition("--anchor-column");
  if (anchorLine === null || anchorColumn === null || (anchorLine === undefined && anchorColumn !== undefined)) {
    return reject("MODEL_VALUE_FLOW_POSITION_INVALID", "provide a positive line and optional positive column");
  }
  if (returns) {
    if (["--anchor-file", "--anchor-symbol", "--anchor-line", "--anchor-column", "--model-package"].some(flag => args.many(flag).length !== 1)) {
      return reject("MODEL_VALUE_RETURN_POSITION_REQUIRED", "provide one value model package and an explicit symbol, file, line and column");
    }
    const { composeLocalReturnOrigin } = await import("./model-value-return.mjs");
    return composeLocalReturnOrigin({
      repoRoot, anchorFile: canonicalAnchor, anchorSymbol, anchorLine, anchorColumn, scopePaths: [canonicalAnchor],
      direction, maxDepth: 1, resultMode, satisfactionThreshold: 100,
    }, packagePath, callPackage, metadataFiles, args.has("--full"));
  }
  try {
    const valueScopes = parameters ? [canonicalAnchor] : scopePaths;
    const configuration = { texts: new Map(), presence: new Map() };
    let initialConfigurationIssue = null;
    if (parameters) {
      const { loadTsJsObservedCallGraphRelations } = await import("../../dist/adapters/tsjs-unified-recursive.js");
      const { captureTsJsRelationConfiguration } = await import("../../dist/adapters/cli/tsjs-code-index.js");
      await loadTsJsObservedCallGraphRelations(resolve(callPackage));
      initialConfigurationIssue = captureTsJsRelationConfiguration(repoRoot, [...valueScopes, ...metadataFiles], canonicalAnchor, configuration);
      trace.parameterConfiguration = [...configuration.presence].map(([file, present]) => ({
        file, present, read: configuration.texts.has(file),
      }));
    }
    let sourceSnapshot;
    let inference;
    const sourceReceiptRef = parameters ? `local-value:${randomUUID()}:source` : null;
    const result = await runUnifiedValueFlow({
      repoRoot, anchorFile, anchorSymbol, anchorLine, anchorColumn, scopePaths: valueScopes,
      direction, maxDepth: 1, resultMode, satisfactionThreshold: 100,
    }, resolve(packagePath), parameters ? {
      retain(source, context) { sourceSnapshot = source; inference = context; },
    } : undefined);
    trace.stoppedAt = result.status;
    trace.decisions = result.decisions;
    trace.readReceipt = result.readReceipt === undefined ? null : sourceReceiptRef === null
      ? result.readReceipt : { ...result.readReceipt, ref: sourceReceiptRef };
    if (result.freshness !== undefined) trace.freshness = result.freshness;
    if (args.has("--full")) trace.candidateInputs = result.groups.map(group => ({
      relationRef: group.candidate.candidateRef, inputs: group.encoded,
    }));
    const base = { ...report, status: result.status, coverage: result.coverage ?? "unknown",
      satisfaction: result.satisfaction ?? null, reasons: result.reasons, model: result.model ?? null,
      ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
      ...(result.openObligations === undefined ? {} : { openObligations: result.openObligations }),
      candidateCount: result.candidateCount ?? null,
      edges: result.freshness && result.freshness.status !== "current" ? []
        : result.decisions.filter(decision => decision.verification.accepted && decision.selected?.option === "judge=true")
        .map(decision => ({ relationRef: decision.relationRef, evidence: decision.verification })),
    };
    if (!parameters) return base;
    trace.parameterStages = [];
    if (sourceSnapshot === undefined || result.freshness?.status !== "current" || initialConfigurationIssue !== null) {
      if (initialConfigurationIssue !== null) trace.parameterConfigurationIssues = [initialConfigurationIssue];
      return { ...base, status: "incomplete", satisfaction: null, coverage: "partial",
        reasons: [...base.reasons, initialConfigurationIssue === null ? "parameter_source_unconfirmed" : "parameter_configuration_unconfirmed"] };
    }
    const { callsWithModel } = await import("./model-calls.mjs");
    const { observeLocalParameterCall, scoreLocalValueParameters } = await import("../../dist/adapters/cli/unified-value-parameter.js");
    const sourceText = sourceSnapshot.source.toString("utf8");
    const parameterEdges = [];
    const handledCalls = [];
    const configurationChecks = [];
    for (const edge of base.edges) {
      const callObservation = observeLocalParameterCall(sourceText, canonicalAnchor, edge.evidence.sink, result.observation);
      if (callObservation === null) continue;
      const stage = { prefixRelationRef: edge.relationRef, sourceReceiptRef, reason: callObservation.reason };
      trace.parameterStages.push(stage);
      if (callObservation.reason !== null) continue;
      const { line, column } = callObservation.position;
      const normalized = new Map([
        ["--scope", [canonicalAnchor]], ["--model-package", [callPackage]], ["--anchor-file", [canonicalAnchor]],
        ["--anchor-line", [String(line)]], ["--anchor-column", [String(column)]], ["--result-mode", ["all"]],
        ["--max-depth", ["1"]], ["--no-log", [true]], ["--full", [true]],
      ]);
      const call = await callsWithModel(repoRoot, valueScopes, {
        one: flag => normalized.get(flag)?.at(-1), many: flag => normalized.get(flag) ?? [],
        has: flag => normalized.has(flag), keys: () => [...normalized.keys()],
      }, { expectedText: sourceText, initialConfiguration: { snapshot: configuration, metadataFiles },
        onConfigurationObserved(recheck) { configurationChecks.push(recheck); } });
      stage.calls = call;
      const confirmed = call.status === "achieved" && call.edges?.length === 1
        ? call.result.report.evidence.find(item => call.edges[0].evidenceRefs.includes(item.id)
          && item.payload.kind === "confirmation" && item.payload.confirmation.reason === null)?.payload.confirmation
        : undefined;
      if (confirmed?.localCall === undefined || confirmed.targetSpan === null || confirmed.target === null || confirmed.source === null) {
        stage.reason = call.reasonCode ?? "parameter_call_unconfirmed";
        continue;
      }
      const scored = scoreLocalValueParameters({ callObservation, observation: result.observation,
        callProof: confirmed, ...inference });
      stage.argument = callObservation.argument;
      stage.callReceiptRef = call.edges[0].receiptRef;
      stage.decisions = scored.decisions;
      stage.reason = scored.reason;
      if (scored.reason === null) handledCalls.push(callObservation.callSite.siteRef);
      parameterEdges.push(...scored.decisions.filter(decision => decision.verification.accepted && decision.selected?.option === "judge=true")
        .map(decision => ({ relationRef: decision.relationRef, kind: "arg_to_param", parentRelationRef: edge.relationRef,
          callReceiptRef: stage.callReceiptRef, evidence: decision.verification })));
    }
    trace.parameterSourceFreshness = await recheckRetainedValueFlowSource(sourceSnapshot);
    trace.parameterConfigurationIssues = configurationChecks.map(recheck => recheck()).filter(reason => reason !== null);
    const remaining = (base.openObligations ?? []).filter(item =>
      item.reason !== "unmodeled_call_effect" || !handledCalls.includes(item.siteRef) || trace.parameterConfigurationIssues.length > 0);
    const fresh = trace.parameterSourceFreshness.status === "current";
    const stageFailures = trace.parameterStages.flatMap(stage => stage.reason === null ? [] : [stage.reason]);
    const reasons = base.reasons.filter(reason => reason !== "forward_coverage_incomplete");
    if (!fresh) reasons.push("parameter_source_unconfirmed");
    if (trace.parameterConfigurationIssues.length > 0) reasons.push("parameter_configuration_unconfirmed");
    if (remaining.length > 0) reasons.push("forward_coverage_incomplete");
    if (trace.parameterStages.length === 0) reasons.push("parameter_continuation_unobserved");
    reasons.push(...stageFailures);
    const achieved = fresh && reasons.length === 0 && remaining.length === 0 && trace.parameterStages.length > 0;
    trace.stoppedAt = achieved ? "parameter_depth_boundary" : "parameter_coverage_incomplete";
    return { ...base, status: achieved ? "achieved" : "incomplete", coverage: achieved ? "complete" : "partial",
      satisfaction: achieved ? 100 : null, reasons: [...new Set(reasons)], openObligations: remaining,
      edges: !fresh ? [] : trace.parameterConfigurationIssues.length > 0 ? base.edges : [...base.edges, ...parameterEdges] };
  } catch (error) {
    trace.stoppedAt = "model_or_observation";
    return reject(error.code ?? "MODEL_VALUE_FLOW_FAILED", error.message);
  }
}
