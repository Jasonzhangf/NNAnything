import { encodeUnifiedCandidateGroup, type FeatureThresholds } from "../../training/unified-encoder.js";
import { isPlainJavaScriptSourceName } from "../../filters/tsjs-symbol-table-policy.js";
import { forwardUnifiedScore, type UnifiedTensors } from "../../training/unified-forward.js";
import { loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, UnifiedModelPackageError } from "../../training/unified-model-package.js";
import { relationStepContext } from "../../training/unified-step-context-builder.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile } from "../../training/unified-thresholds.js";
import { VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION, VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID } from "../../training/value-flow-branch-encoder.js";
import { observeTsJsPropertyRead, type PropertyEvidenceWindow } from "./tsjs-property-observation.js";

type Binding = PropertyEvidenceWindow["receiver"];
type Site = PropertyEvidenceWindow["sites"][number];

function sameAllocation(a: Binding | null, b: Binding | null): boolean {
  return a !== null && b !== null
    && a.declaration.offset === b.declaration.offset && a.declaration.endOffset === b.declaration.endOffset
    && a.allocation.offset === b.allocation.offset && a.allocation.endOffset === b.allocation.endOffset;
}

function verifyPropertyChoice(window: PropertyEvidenceWindow, write: Site, choice: string | undefined) {
  const interveningWrites = window.sites.filter(site => site.beforeRead
    && write.write.endOffset <= site.write.offset && site.write.endOffset <= window.read.whole.offset
    && site.field?.decoded === window.read.field.decoded && sameAllocation(site.binding, window.receiver));
  const reaches = write.beforeRead && write.write.endOffset <= window.read.whole.offset
    && write.field?.decoded === window.read.field.decoded && sameAllocation(write.binding, window.receiver)
    && interveningWrites.length === 0;
  const accepted = choice === (reaches ? "judge=true" : "judge=false");
  return { accepted, reason: accepted ? "property_proposal_verified"
    : choice === undefined ? "model_score_tie" : choice === "judge=unknown" ? "open_unknown" : "property_proposal_contradicted",
    observationRef: window.receipt.ref, write, read: window.read, region: window.region, interveningWrites };
}

function evaluatePropertyWindow(window: PropertyEvidenceWindow, thresholds: FeatureThresholds, tensors: UnifiedTensors) {
  const hasIdentity = (site: Site) => site.kind !== "unsupported_write" && site.binding !== null && site.field !== null;
  const admitted = window.sites.filter(hasIdentity);
  const sourceCoverageGap = window.sites.some(site => site.beforeRead && !hasIdentity(site));
  if (sourceCoverageGap || admitted.length > 128 || admitted.length === 0) {
    return { reason: sourceCoverageGap ? "property_candidate_unobserved"
      : admitted.length > 128 ? "candidate_truncated" : "property_candidate_set_empty",
    candidateCount: admitted.length, decisions: [] };
  }
  const { read, receipt } = window;
  const evidenceRefs = [receipt.ref];
  const known = <T>(value: T) => ({ state: "known" as const, value, evidenceRefs });
  const readRef = `property-read:${read.field.offset}:${read.field.endOffset}`;
  const decisions = admitted.map(write => {
    const writeRef = `property-write:${write.write.offset}:${write.write.endOffset}`;
    const relationRef = `reaching_def:${writeRef}->${readRef}`;
    const context = relationStepContext({
      sampleId: relationRef, stepId: relationRef, requestId: receipt.ref, sourceGroup: "property-origin",
      language: isPlainJavaScriptSourceName(receipt.file) ? "js" : "ts", semanticStratum: "value_flow", partition: "runtime",
      derivationFamily: "property-origin", adapterRef: "tsjs.property-origin",
      entryFile: receipt.file, targetRef: relationRef, pendingRelationRef: relationRef, evidenceRefs,
      observedFacts: [writeRef, readRef, "reaching_def"], failureMode: null,
      relationshipProjection: {
        relationKind: known("reaching_def"), sourceSiteRef: known(writeRef), sinkSiteRef: known(readRef),
        sourceRoleAndOrdinal: known({ roleIndex: 1, ordinalIndex: 0 }),
        sinkRoleAndOrdinal: known({ roleIndex: 1, ordinalIndex: 0 }),
        orderFlowAndCoverage: known({ orderFlowIndex: 7, coverageIndex: 2 }),
        bindingResolution: known("not_applicable"), evidenceRefs,
      },
    });
    const judges = context.candidateGroup.candidates.filter(item => item.optionSemantics.startsWith("judge="));
    const encoded = encodeUnifiedCandidateGroup({ ...context,
      candidateGroup: { ...context.candidateGroup, candidates: judges, count: judges.length } }, thresholds);
    const later = admitted.filter(site => site.beforeRead && write.write.endOffset <= site.write.offset
      && site.write.endOffset <= read.whole.offset);
    const capped = (count: number) => Math.min(2, count) / 2;
    const slots = [
      Number(sameAllocation(write.binding, window.receiver)),
      Number(write.field?.decoded === read.field.decoded),
      Number(write.beforeRead),
      capped(later.filter(site => sameAllocation(site.binding, write.binding)).length),
      capped(later.filter(site => site.field?.decoded === write.field?.decoded).length),
      capped(later.filter(site => sameAllocation(site.binding, write.binding) && site.field?.decoded === write.field?.decoded).length),
    ];
    const inputs = encoded.map(({ candidateRef, vector, missingMode }, index) => ({
      candidateRef, option: judges[index]!.optionSemantics, vector: vector.map((value, slot) => slots[slot - 45] ?? value),
      missingMode: missingMode.filter(mode => mode.slotIndex < 45 || mode.slotIndex > 50),
    }));
    const scores = inputs.map(({ candidateRef, option, vector }) => ({ candidateRef, option, score: forwardUnifiedScore(vector, tensors) }));
    if (scores.some(item => !Number.isFinite(item.score))) throw new TypeError("nonfinite property-origin score");
    const [first, second] = [...scores].sort((a, b) => b.score - a.score);
    const selected = first!.score > second!.score ? first! : null;
    return { relationRef, inputs, scores, selected, verification: verifyPropertyChoice(window, write, selected?.option) };
  });
  return { reason: null, candidateCount: admitted.length, decisions };
}

export async function runUnifiedPropertyOrigin(request: Parameters<typeof observeTsJsPropertyRead>[0], packagePath: string, full: boolean) {
  const resource = await loadUnifiedModelPackageFromFile(packagePath);
  const pkg = resource.package;
  if (pkg.modelId !== VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID || pkg.encoderVersion !== VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION
    || pkg.route.domain !== "tsjs" || pkg.route.decisionKind !== "R"
    || pkg.calibration !== "uncalibrated" || pkg.adoption !== "not_applied") {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "dedicated property origin package required");
  }
  const thresholds = await loadFeatureThresholdsFromFile(resource.resolvedResources.thresholdsPath);
  await loadMissingModeTableFromFile(resource.resolvedResources.missingModeTablePath);
  if (thresholds.route !== "tsjs/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "property thresholds use another route");
  const { packageRef, modelId, version, route, tensors } = resource.bind();
  const { encoderVersion } = pkg;
  let evaluated: ReturnType<typeof evaluatePropertyWindow> | undefined;
  const observation = await observeTsJsPropertyRead(request, window => {
    evaluated = evaluatePropertyWindow(window, thresholds, tensors);
  });
  const decisions = evaluated?.decisions ?? [];
  const fresh = observation.trace.freshness === "current";
  const accepted = decisions.filter(item => item.verification.accepted && item.selected?.option === "judge=true");
  const edges = fresh ? accepted.map(({ relationRef, verification }) => ({ relationRef, kind: "reaching_def", evidence: verification })) : [];
  const complete = observation.status === "observed" && evaluated?.reason === null && edges.length === 1
    && decisions.every(item => item.verification.accepted);
  const reasons = [
    ...("reason" in observation ? [observation.reason] : ("gaps" in observation ? observation.gaps.map(gap => gap.reason) : [])),
    ...(evaluated?.reason ? [evaluated.reason] : []),
    ...decisions.filter(item => !item.verification.accepted).map(item => item.verification.reason),
  ];
  return { schema: "nnanything.nn-code.property-origin.v1", status: complete ? "achieved" : "incomplete",
    coverage: complete ? "complete" : "partial", satisfaction: complete ? 100 : null,
    reasons: [...new Set(reasons)], model: { packageRef, modelId, version, encoderVersion, route }, observation,
    candidateCount: evaluated?.candidateCount ?? 0, edges,
    trace: { backend: "tsjs.property-origin.unified-64", readReceipt: observation.trace.readReceipt, freshness: observation.trace.freshness,
      decisions: decisions.map(({ inputs, ...decision }) => full ? { ...decision, inputs } : decision) },
  };
}
