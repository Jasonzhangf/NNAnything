import { randomUUID } from "node:crypto";
import { encodeUnifiedCandidateGroup, type Candidate, type DeclarationRequest, type EncoderMissingMode, type FeatureThresholds,
  type StepContext } from "../../training/unified-encoder.js";
import { isTrainedRustValueRelationVersion, loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, MODEL_NOT_FOUND,
  RUST_VALUE_RELATION_DIAGNOSTIC_VERSION, RUST_VALUE_RELATION_ENCODER_VERSION, RUST_VALUE_RELATION_MODEL_ID,
  RUST_VALUE_SCOPE_ENCODER_VERSION, rustValueRelationFrozenVersion,
  UnifiedModelPackageError } from "../../training/unified-model-package.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, UNIFIED_FEATURE_THRESHOLDS_SCHEMA,
  UNIFIED_MISSING_MODE_SCHEMA } from "../../training/unified-thresholds.js";
import { observeRustBodySyntax } from "./rust-body-syntax.js";
import { projectValues, type PathEvent, type ValueRequest } from "./rust-value-observation.js";
import { canCheckRustValueCrate, checkRustRetainedWriteLegality, rustValueWriteFacts, verifyRustSelectedWrite, type ValueWrite } from "./rust-value-write-proof.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Scope = StepContext<DeclarationRequest>;
type Outcome = Scope["action"]["outcome"];
type Projection = ReturnType<typeof projectValues>;
type RelationEvidence = { anchor: PathEvent; writes: readonly ValueWrite[];
  declarations: ReturnType<typeof rustValueWriteFacts>["declarations"] };
type Proof = { chosenWrite: ValueWrite; anchor: PathEvent; decision: string; sourceReceipt: string };
type RetainedSource = { receipt: string; repo: string; file: string; text: string };

const schema = "nnanything.nn-code.rust-value-relation.v1";
const route = { domain: "rust", decisionKind: "R" } as const;
const skillRef = "rust:observe-value-body";
const maxWrites = 16;
const slots = [
  [14, "G1", "rust.value.earlier-pattern-block-contains-assignment-outside-read"],
  [15, "G1", "rust.value.assignment-expression"],
  [23, "G2", "rust.value.candidate-before-read"],
  [31, "G3", "rust.value.candidate-block-contains-read"],
  [51, "G6", "rust.value.other-syntactic-writes-before-read"],
] as const;
const scopeSlots = [
  [16, "G2", "rust.value.later-same-name-pattern-in-read-block"],
  [17, "G2", "rust.value.later-write-without-observed-block-separation"],
] as const;
const unsetBinding = [
  [44, "G5", "x[44].visibleBinding"], [45, "G5", "x[45].matchingName"], [46, "G5", "x[46].matchingKind"],
  [61, "G7", "x[61].matchingModule"], [62, "G7", "x[62].matchingDeclaration"],
] as const;

function offsetRef(write: Pick<ValueWrite, "span">): string {
  return JSON.stringify([write.span.startByte, write.span.endByte]);
}

export async function loadRustValueRelationModel(path: string) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { modelId, encoderVersion, version, resources, calibration, adoption } = loaded.package;
  const frozen = rustValueRelationFrozenVersion(encoderVersion);
  const diagnostic = encoderVersion === RUST_VALUE_RELATION_ENCODER_VERSION && version === RUST_VALUE_RELATION_DIAGNOSTIC_VERSION;
  const trained = isTrainedRustValueRelationVersion(encoderVersion, version);
  if (modelId !== RUST_VALUE_RELATION_MODEL_ID || (version !== frozen && !trained && !diagnostic)
    || loaded.package.route.domain !== route.domain || loaded.package.route.decisionKind !== route.decisionKind
    || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "expected an isolated Rust local value package");
  }
  const [thresholds] = await Promise.all([
    loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath, encoderVersion),
    loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid value resources");
  });
  if (thresholds.route !== "rust/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "invalid Rust value thresholds route");
  return { model: { modelId, encoderVersion, version, route, packageRef: loaded.packagePath,
    diagnostic }, thresholds, tensors: loaded.bind().tensors };
}

export function rejectRustValueRelation(request: unknown, reasonCode: string, stoppedAt: "request" | "model_load") {
  return { schema, request, model: null, status: "rejected", reasonCode, relation: null, modelSelections: [],
    trace: { stoppedAt, reads: [] } };
}

function valueFacts(write: ValueWrite, evidence: RelationEvidence, scopeOrder: boolean): number[] {
  const { anchor, declarations, writes } = evidence;
  const readStart = anchor.span.startByte;
  const assignment = write.kind === "ordinary_assignment";
  const earlierPatterns = assignment ? declarations.filter(declaration =>
    declaration.span.endByte <= write.span.startByte
    && declaration.blockSpan.startByte <= write.span.startByte && write.span.endByte <= declaration.blockSpan.endByte
    && !(declaration.blockSpan.startByte <= readStart && anchor.span.endByte <= declaration.blockSpan.endByte)).length : 0;
  const between = writes.filter(other => other !== write && write.span.endByte <= other.span.startByte
    && other.span.endByte <= readStart);
  const base = [Math.min(earlierPatterns, 2) / 2, Number(assignment), Number(write.span.endByte <= readStart),
    Number(write.blockSpan.startByte <= readStart && readStart < write.blockSpan.endByte), between.length / (between.length + 1)];
  if (!scopeOrder) return base;
  const inReadBlock = declarations.filter(declaration => write.span.endByte < declaration.span.endByte
    && declaration.span.endByte <= readStart && declaration.blockSpan.startByte <= readStart && readStart < declaration.blockSpan.endByte).length;
  const sameRegion = between.filter(other => !declarations.some(declaration =>
    (declaration.span.endByte <= other.span.startByte || offsetRef(declaration) === offsetRef(other))
    && declaration.blockSpan.startByte <= other.span.startByte && other.span.endByte <= declaration.blockSpan.endByte
    && !(declaration.blockSpan.startByte <= readStart && anchor.span.endByte <= declaration.blockSpan.endByte))).length;
  return [...base, inReadBlock / (inReadBlock + 1), sameRegion / (sameRegion + 1)];
}

export function encodeRustValueRelationStep(context: Scope, thresholds: FeatureThresholds, relationEvidence: RelationEvidence | null) {
  const scopeOrder = thresholds.encoderVersion === RUST_VALUE_SCOPE_ENCODER_VERSION;
  const activeSlots = scopeOrder ? [...slots, ...scopeSlots] : slots;
  const byCandidate = new Map(relationEvidence?.writes.map(write => [offsetRef(write), valueFacts(write, relationEvidence, scopeOrder)]) ?? []);
  return encodeUnifiedCandidateGroup(context, thresholds).map((row, index) => {
    const vector = [...row.vector];
    const missingMode: EncoderMissingMode[] = [...row.missingMode];
    if (relationEvidence) {
      const target = context.candidateGroup.candidates[index]!.targetRef;
      const facts = target === null ? undefined : byCandidate.get(target);
      activeSlots.forEach(([slotIndex, block, fieldRef], slot) => {
        vector[slotIndex] = facts?.[slot] ?? -1;
        if (facts === undefined) missingMode.push({ slotIndex, block, fieldRef, reason: "not_requested", fill: -1 });
      });
    }
    for (const [slotIndex, block, fieldRef] of unsetBinding) {
      if (vector[slotIndex] === -1) missingMode.push({ slotIndex, block, fieldRef, reason: "not_requested", fill: -1 });
    }
    return { ...row, vector, missingMode };
  });
}

export function createRustValueStepScorer(request: ValueRequest, requestRef: string,
  { thresholds, tensors }: Awaited<ReturnType<typeof loadRustValueRelationModel>>) {
  const goalRef = requestRef + ":origin";
  const modelSelections: { context: Scope; vectors: ReturnType<typeof encodeUnifiedCandidateGroup>; rawScores: { candidateRef: string; score: number }[];
    selected: string | null; selectedTarget: string | null; reason: string | null; relationEvidence: RelationEvidence | null }[] = [];

  function choose(options: readonly string[], state: { receipt: string | null; outcome: Outcome; gap: string | null } | null,
    relationEvidence: RelationEvidence | null = null) {
    const stepId = requestRef + ":step:" + modelSelections.length;
    const receipt = state?.receipt ?? null;
    const evidenceRefs = receipt ? [receipt] : [];
    const anchorRef = relationEvidence && offsetRef(relationEvidence.anchor);
    const evidence: Scope["state"]["evidence"] = receipt
      ? [{ evidenceRef: receipt, typeStep: "syntax", scopeRef: request.file, observedRevision: 1, resultRef: anchorRef ?? null }] : [];
    const candidates: Candidate[] = options.map(option => ({ candidateRef: stepId + ":" + option, goalRef, skillRef,
      candidateKind: relationEvidence ? "relation" : option === "observe" ? "action" : "control",
      optionSemantics: relationEvidence ? option === "unknown" ? "judge=unknown" : "judge=true" : option,
      arguments: [], targetRef: relationEvidence ? option === "unknown" ? null : option : request.file,
      bindingProjection: null, edgeRef: null, parameterProjection: [], evidenceRefs }));
    const context: Scope = { contextId: stepId, requestRef, stepId, route, inputSchema: "nnanything.unified-step.v1",
      goal: { goalRef, kind: "verify", targetRef: JSON.stringify([request.file, request.line, request.column]),
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      skills: [{ skillRef, skillKey: "rust:source-read", contractVersion: "1", semanticClass: "observe",
        parameterSchema: { schemaVersion: "1", parameters: [] }, capabilities: [], effects: ["read_only"],
        executorRef: "rustc_ast_unpretty", ordering: "ordered" }],
      state: { stateRef: stepId, revision: receipt ? 1 : 0, objectRefs: anchorRef ? [anchorRef] : [request.file],
        facts: anchorRef ? [{ factRef: anchorRef, predicateRef: "rust:read-path",
          value: { state: "known", value: anchorRef, evidenceRefs }, evidence }] : [], evidence, conflicts: [] },
      action: { previousActionRef: state ? skillRef : null, receiptRef: receipt, outcome: state?.outcome ?? "none" },
      evaluation: { conditionStates: [], gaps: state?.gap ? [state.gap] : [] },
      executionPolicy: { remainingBudget: { state: "known", value: 1, evidenceRefs }, allowedEffects: ["read_only"], authorizationRevision: 0 },
      missingProjections: [], bindingProjections: [], bindingEdges: [],
      candidateGroup: { candidateGroupRef: stepId, count: candidates.length, enumeration: "complete", candidates },
    };
    const vectors = encodeRustValueRelationStep(context, thresholds, relationEvidence);
    const decision = scoreTsJsSymbolGroup(vectors, tensors);
    const selected = candidates.find(item => item.candidateRef === decision.selected?.candidateRef);
    modelSelections.push({ context, vectors, rawScores: decision.scores, selected: selected?.optionSemantics ?? null,
      selectedTarget: selected?.targetRef ?? null, reason: decision.reason, relationEvidence });
    return { stepId, selected, reason: decision.reason };
  }
  return { choose, modelSelections };
}

export async function runRustValueRelation(repo: string, request: ValueRequest, packagePath: string | null, includeSource = false) {
  if (!packagePath) return rejectRustValueRelation(request, "MODEL_PACKAGE_REQUIRED", "model_load");
  const loaded = await loadRustValueRelationModel(packagePath).catch((error: unknown) => {
    if (error instanceof UnifiedModelPackageError && (error.code === MODEL_NOT_FOUND || error.code === MODEL_INCOMPATIBLE)) return error;
    throw error;
  });
  if (loaded instanceof UnifiedModelPackageError) {
    const code = typeof loaded.detail.resource === "string" ? MODEL_INCOMPATIBLE : loaded.code;
    return rejectRustValueRelation(request, code, "model_load");
  }
  const { model } = loaded;
  const { choose, modelSelections } = createRustValueStepScorer(request, randomUUID(), loaded);
  let projection: Projection | null = null;
  let retainedSource: RetainedSource | null = null;
  let proof: Proof | null = null;
  let legality: Awaited<ReturnType<typeof checkRustRetainedWriteLegality>> | null = null;
  let reasonCode: string | null = null;

  const first = choose(["observe", "DEFER"], null);
  const source = first.selected?.optionSemantics === "observe"
    ? await observeRustBodySyntax(repo, request.file, async (syntax, receipt, bytes, lines, rustc) => {
      if (includeSource) retainedSource = { receipt, repo, file: request.file, text: bytes.toString("utf8") };
      const current = projectValues(syntax, bytes, lines, request, receipt, true);
      projection = current;
      const anchor = current.anchor;
      if (current.status !== "observed" || anchor?.kind !== "bare_path" || anchor.role !== "rvalue") {
        reasonCode = current.boundary?.reasonCode ?? current.reasonCode ?? "RUST_VALUE_ANCHOR_UNASSESSED";
        return;
      }
      const facts = rustValueWriteFacts(current.events, anchor);
      if (!facts.writes.length || facts.writes.length > maxWrites) {
        reasonCode = "RUST_VALUE_WRITE_SCOPE_UNASSESSED";
        return;
      }
      const decision = choose([...facts.writes.map(offsetRef), "unknown"],
        { receipt, outcome: "success", gap: null }, { ...facts, anchor });
      const write = facts.writes.find(item => offsetRef(item) === decision.selected?.targetRef);
      if (!write) {
        reasonCode = decision.reason ?? "RUST_VALUE_RELATION_UNCONFIRMED";
        return;
      }
      if (!canCheckRustValueCrate(lines)) {
        reasonCode = "RUST_VALUE_CRATE_SCOPE_UNASSESSED";
        return;
      }
      legality = await checkRustRetainedWriteLegality(rustc, bytes);
      if (!legality.legal) {
        reasonCode = "RUST_VALUE_WRITE_ILLEGAL";
        return;
      }
      if (!verifyRustSelectedWrite(write, facts.writes, facts.declarations, anchor)) {
        reasonCode = "RUST_VALUE_RELATION_UNCONFIRMED";
        return;
      }
      proof = { chosenWrite: write, anchor, decision: decision.stepId, sourceReceipt: receipt };
    }) : null;
  const fresh = source?.status === "observed";
  const verified = fresh ? proof as Proof | null : null;
  const observation = fresh ? projection as Projection | null : null;
  const captured = fresh ? retainedSource as RetainedSource | null : null;
  if (!fresh) reasonCode = source?.reasonCode ?? first.reason ?? "RUST_VALUE_MODEL_DEFERRED_READ";
  const terminal = choose(verified ? ["RETURN", "DEFER"] : ["DEFER"],
    { receipt: fresh ? source.trace.sourceReceipt : null, outcome: verified ? "success" : "unknown", gap: reasonCode });
  const relation = terminal.selected?.optionSemantics === "RETURN" ? verified : null;
  return { schema, request, model, status: relation ? "achieved" : "incomplete", reasonCode: relation ? null
    : reasonCode ?? terminal.reason ?? "RUST_VALUE_MODEL_DEFERRED_COMPLETION", relation,
    modelSelections: fresh ? modelSelections : modelSelections.map(selection => ({ ...selection, relationEvidence: null })),
    trace: { ...source?.trace, reads: source?.trace.reads ?? [], validSource: fresh, observation,
      ...(captured ? { retainedSource: captured } : {}), legality,
      terminal: terminal.selected?.optionSemantics ?? null } };
}
