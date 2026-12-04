import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { captureTsJsRelationConfiguration } from "../../dist/adapters/cli/tsjs-code-index.js";
import { loadTsJsObservedCallGraphRelations } from "../../dist/adapters/tsjs-unified-recursive.js";
import { recheckRetainedValueFlowSource, runUnifiedValueFlow } from "../../dist/adapters/cli/unified-value-flow.js";
import {
  observeLocalReturnCall, scoreLocalReturnOperands, scoreLocalReturnReceivers, verifyNormalLocalReturn,
} from "../../dist/adapters/cli/unified-value-return.js";
import { callsWithModel } from "./model-calls.mjs";
import { VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION } from "../../dist/training/value-flow-branch-encoder.js";

export async function composeLocalReturnOrigin(
  request, valueModelPath, callsModelPath, metadataFiles, full, experimentalProjection,
) {
  const sourceReceiptRef = `local-return:${randomUUID()}:source`;
  const trace = { backend: "tsjs.return-origin.unified-64", scopePaths: request.scopePaths, sourceReceiptRef,
    readReceipt: null, configuration: [], decisions: [], stages: [], stoppedAt: "request" };
  const report = { schema: "nnanything.nn-code.model-value-flow.v1", trace };
  const finish = (status, reasons, edges = [], model = null) => ({
    ...report, status, reasons, edges, model, coverage: status === "achieved" ? "complete" : "partial",
    satisfaction: status === "achieved" ? 100 : null,
  });
  try {
    await loadTsJsObservedCallGraphRelations(resolve(callsModelPath));
    const { repoRoot, anchorFile } = request;
    const configuration = { texts: new Map(), presence: new Map() };
    const knownScope = [...request.scopePaths, ...metadataFiles];
    const configurationIssue = captureTsJsRelationConfiguration(repoRoot, knownScope, anchorFile, configuration);
    trace.configuration = [...configuration.presence].map(([file, present]) => ({
      file, present, read: configuration.texts.has(file),
    }));
    if (configurationIssue !== null) {
      trace.stoppedAt = "configuration_observation";
      trace.configurationIssues = [configurationIssue];
      return finish("incomplete", ["return_configuration_unconfirmed"]);
    }
    const configurationChecks = [];
    let retained;
    let scoring;
    let observedCall;
    let normal;
    let callIssue = "return_call_not_observed";
    const prefix = await runUnifiedValueFlow(request, resolve(valueModelPath), {
      retain(source, inference) { retained = source; scoring = { ...inference, sourceReceiptRef }; },
      async observeLocalCompletion(text, anchor, observation) {
        observedCall = observeLocalReturnCall(text, anchorFile, anchor, observation);
        if (observedCall === null) return undefined;
        const { line, column } = observedCall.position;
        const normalized = new Map([
          ["--scope", request.scopePaths], ["--model-package", [callsModelPath]], ["--anchor-file", [anchorFile]],
          ["--anchor-line", [String(line)]], ["--anchor-column", [String(column)]], ["--result-mode", ["all"]],
          ["--max-depth", ["1"]], ["--no-log", [true]], ["--full", [true]],
        ]);
        const calls = await callsWithModel(repoRoot, request.scopePaths, {
          one: key => normalized.get(key)?.at(-1), many: key => normalized.get(key) ?? [],
          has: key => normalized.has(key), keys: () => [...normalized.keys()],
        }, { expectedText: text, initialConfiguration: { snapshot: configuration, metadataFiles },
          onConfigurationObserved(recheck) { configurationChecks.push(recheck); } });
        const step = { kind: "invocation", call: calls, depthCost: 0 };
        trace.stages.push(step);
        const edge = calls.status === "achieved" && calls.edges?.length === 1 ? calls.edges[0] : undefined;
        const confirmed = edge && calls.result.report.evidence.find(item => item.validity === "valid"
          && edge.evidenceRefs.includes(item.id) && item.payload.kind === "confirmation"
          && item.payload.confirmation.reason === null)?.payload.confirmation;
        if (!confirmed?.localCall || !confirmed.targetSpan || !confirmed.target || !confirmed.source || !confirmed.callerSpan) {
          callIssue = calls.reasonCode ?? "return_call_unconfirmed";
          step.reason = callIssue;
          return undefined;
        }
        normal = verifyNormalLocalReturn(observedCall, confirmed, edge.receiptRef);
        callIssue = normal === null ? "return_effect_out_of_slice" : null;
        step.reason = callIssue;
        step.completion = normal?.completion;
        return normal?.completion;
      },
    });
    trace.readReceipt = prefix.readReceipt === undefined ? null : { ...prefix.readReceipt, ref: sourceReceiptRef };
    trace.decisions = prefix.decisions;
    if (full) trace.candidateInputs = prefix.groups.map(group => ({ relationRef: group.candidate.candidateRef, inputs: group.encoded }));
    const reasons = [...prefix.reasons];
    trace.receiverProjection = experimentalProjection ?? (prefix.model?.encoderVersion === VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION
      ? "receiver-write-kind.v2" : "receiver-position.v1");
    const edges = [];
    const record = (decision, depth, evidence) => {
      if (decision.verification.accepted && decision.selected?.option === "judge=true") {
        edges.push({ relationRef: decision.relationRef, kind: decision.kind ?? "reaching_def", depth, evidence });
      }
    };
    const recordStage = (kind, stage, depth) => {
      const decisions = stage.decisions.map(({ inputs, ...decision }) => full ? { ...decision, inputs } : decision);
      trace.stages.push({ kind, decisions, reason: stage.reason, depthCost: 1 });
      if (stage.reason !== null) reasons.push(stage.reason);
      for (const decision of stage.decisions) record(decision, depth, decision.evidence);
    };
    trace.stoppedAt = "reaching_definition";
    if (normal?.completion !== undefined && prefix.freshness?.status === "current") {
      for (const decision of prefix.decisions) record(decision, 1, decision.verification);
    }
    if (prefix.status === "achieved" && edges.length === 1 && normal?.completion !== undefined) {
      if (edges[0].evidence.source.siteRef !== observedCall.write.siteRef) {
        reasons.push("return_call_write_overwritten");
      } else {
        const receivers = scoreLocalReturnReceivers(observedCall, normal, prefix.observation, edges[0].relationRef, scoring, trace.receiverProjection);
        trace.stoppedAt = "return_to_call_lhs";
        recordStage(trace.stoppedAt, receivers, 2);
        if (receivers.reason === null && receivers.selectedSite !== null) {
          const operands = scoreLocalReturnOperands(observedCall, normal, receivers.selectedSite, scoring);
          trace.stoppedAt = "return_from_fn";
          recordStage(trace.stoppedAt, operands, 3);
        }
      }
    } else {
      if (callIssue !== null) reasons.push(callIssue);
      if (reasons.length === 0) reasons.push("return_reaching_definition_unconfirmed");
    }
    if (retained !== undefined) {
      trace.freshness = await recheckRetainedValueFlowSource(retained);
      if (trace.freshness.status !== "current") reasons.push("return_source_unconfirmed");
    }
    trace.configurationIssues = configurationChecks.map(recheck => recheck()).filter(issue => issue !== null);
    if (trace.configurationIssues.length > 0) reasons.push("return_configuration_unconfirmed");
    const fresh = trace.freshness?.status === "current" && trace.configurationIssues.length === 0;
    if (retained !== undefined && !fresh) {
      const stale = receipt => ({ ...receipt, validity: receipt.validity === "conflicted" ? "conflicted" : "stale" });
      trace.readReceipt = stale(trace.readReceipt);
      trace.decisions = trace.decisions.map(stale);
      for (const stage of trace.stages) {
        stage.validity = "stale";
        if (stage.completion !== undefined) stage.completion = stale(stage.completion);
        if (stage.decisions !== undefined) stage.decisions = stage.decisions.map(stale);
        if (stage.call?.result?.report !== undefined) {
          const { call } = stage;
          stage.call = { ...call, validity: "stale",
            trace: { ...call.trace, bodyReceipts: call.trace.bodyReceipts?.map(stale) },
            result: { ...call.result, report: { ...call.result.report, evidence: call.result.report.evidence.map(stale) } } };
        }
      }
    }
    const achieved = fresh && reasons.length === 0 && edges.length === 3;
    if (achieved) trace.stoppedAt = "return_depth_boundary";
    return finish(achieved ? "achieved" : "incomplete", [...new Set(reasons)], fresh ? edges : [], prefix.model ?? null);
  } catch (error) {
    trace.stoppedAt = "model_or_observation";
    return { ...report, status: "rejected", reasonCode: error.code ?? "MODEL_VALUE_RETURN_FAILED", message: error.message };
  }
}
