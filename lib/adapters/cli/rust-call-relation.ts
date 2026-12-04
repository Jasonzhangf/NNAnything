import { randomUUID } from "node:crypto";
import type { RustSymbolRecord } from "../../filters/rust-symbol-table-policy.js";
import { encodeUnifiedCandidateGroup, type Candidate, type DeclarationRequest, type EncoderMissingMode, type FeatureThresholds,
  type StepContext } from "../../training/unified-encoder.js";
import { loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, MODEL_NOT_FOUND, RUST_CALL_RELATION_BALANCED_VERSION, RUST_CALL_RELATION_DIAGNOSTIC_VERSION,
  RUST_CALL_RELATION_ENCODER_VERSION, RUST_CALL_RELATION_LEXICAL_ENCODER_VERSION, RUST_CALL_RELATION_LEXICAL_TRAINED_VERSION, RUST_CALL_RELATION_MODEL_ID,
  RUST_CALL_RELATION_PAIRED_VERSION,
  RUST_CALL_RELATION_TRAINED_VERSION, rustCallRelationFrozenVersion, UnifiedModelPackageError } from "../../training/unified-model-package.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, UNIFIED_FEATURE_THRESHOLDS_SCHEMA,
  UNIFIED_MISSING_MODE_SCHEMA } from "../../training/unified-thresholds.js";
import { observeRustBodySyntax, sourceRanges } from "./rust-body-syntax.js";
import { projectCalls } from "./rust-call-observation.js";
import { rustIdentifierName, rustRootInventory } from "./rust-source-observation.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Position = { line: number; column: number };
type Calls = { kind: "calls"; file: string; maxDepth: 1 | 2; entry: { name: string } | { position: Position } };
type References = { kind: "references"; file: string; name: string };
type Request = Calls | References;
type Body = ReturnType<typeof projectCalls>;
type Call = Body["candidates"][number];
type Choice = "observe" | "DEFER" | "RETURN" | "judge=true" | "judge=false" | "judge=unknown";
type Scope = StepContext<DeclarationRequest>;
type RustTarget = { ref: string; symbol: RustSymbolRecord; sourceReceipt: string };
type Relation = { call: Call; target: RustTarget };
type StepState = { receipt: string | null; outcome: Scope["action"]["outcome"]; gaps: readonly string[]; observationRef?: string };
type Edge = { occurrence: string; caller: NonNullable<Body["caller"]>; call: Call; target: RustTarget;
  depth: number; decision: string; verification: string; observationRef: string };
type Disposition = { subject: string; reasonCode: string; decision?: string; observationRef?: string };
type Observation = { observationRef: string; target: RustTarget; body: Body; reusedFrom: string | null; selectedBy: string };
type Admission = { occurrence: string; target: RustTarget; verification: string; observationRef: string | null };

const schema = "nnanything.nn-code.rust-call-relation.v1";
export const rustCallRelationOptions = ["judge=true", "judge=false", "judge=unknown"] as const;
const route = { domain: "rust", decisionKind: "R" } as const;
const readBudget = 64;
const groupBudget = 256;
const skillRef = "rust:observe-call-body";
const unboundSlots = [
  [44, "G5", "x[44].visibleBinding"], [45, "G5", "x[45].matchingName"], [46, "G5", "x[46].matchingKind"],
  [61, "G7", "x[61].matchingModule"], [62, "G7", "x[62].matchingDeclaration"],
] as const;

export async function loadRustCallRelationModel(packagePath: string) {
  const loaded = await loadUnifiedModelPackageFromFile(packagePath);
  const { modelId, encoderVersion, version, calibration, adoption, resources } = loaded.package;
  const frozenVersion = rustCallRelationFrozenVersion(encoderVersion);
  const existingVersion = encoderVersion === RUST_CALL_RELATION_ENCODER_VERSION
    && [RUST_CALL_RELATION_DIAGNOSTIC_VERSION, RUST_CALL_RELATION_TRAINED_VERSION, RUST_CALL_RELATION_BALANCED_VERSION].includes(version);
  const lexicalVersion = encoderVersion === RUST_CALL_RELATION_LEXICAL_ENCODER_VERSION
    && [RUST_CALL_RELATION_LEXICAL_TRAINED_VERSION, RUST_CALL_RELATION_PAIRED_VERSION].includes(version);
  if (modelId !== RUST_CALL_RELATION_MODEL_ID || (version !== frozenVersion && !existingVersion && !lexicalVersion)
    || loaded.package.route.domain !== route.domain || loaded.package.route.decisionKind !== route.decisionKind
    || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "expected an isolated Rust call relation package");
  }
  const [thresholds] = await Promise.all([
    loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath, encoderVersion),
    loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid relation resources");
  });
  if (thresholds.route !== "rust/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "invalid Rust relation thresholds route");
  return { model: { modelId, encoderVersion, version, route, packageRef: loaded.packagePath,
    diagnostic: version === RUST_CALL_RELATION_DIAGNOSTIC_VERSION }, thresholds, tensors: loaded.bind().tensors };
}

export function rejectRustCallRelation(request: unknown, reasonCode: string, stoppedAt: "request" | "model_load") {
  return { schema, request, model: null, status: "rejected", reasonCode, outcome: null, edges: [], references: [],
    coverage: { complete: false, transitiveCoverage: "unassessed", gaps: [], depthLimits: [], dispositions: [] },
    modelSelections: [], trace: { stoppedAt, reads: [] } };
}

export function encodeRustCallRelationStep(context: Scope, thresholds: FeatureThresholds, relation: Relation | null) {
  const plainVectors = encodeUnifiedCandidateGroup(context, thresholds);
  const name = relation ? rustIdentifierName(relation.call.calleeSpelling) : null;
  const matching = relation?.call.bindings.filter(binding => rustIdentifierName(binding.spelling) === name) ?? [];
  const patternCount = Math.min(matching.filter(binding => binding.kind === "pattern").length, 2) / 2;
  const parameterCount = Math.min(matching.filter(binding => binding.kind === "parameter").length, 2) / 2;
  return plainVectors.map(row => {
    const vector = [...row.vector];
    if (relation) {
      if (thresholds.encoderVersion === RUST_CALL_RELATION_LEXICAL_ENCODER_VERSION) {
        vector[23] = Number(matching.length > 0);
      } else {
        vector[23] = patternCount;
        vector[31] = parameterCount;
      }
      vector[45] = Number(name === rustIdentifierName(relation.target.symbol.name));
    }
    const missingMode: EncoderMissingMode[] = [...row.missingMode];
    for (const [slotIndex, block, fieldRef] of unboundSlots) {
      if (vector[slotIndex] === -1) missingMode.push({ slotIndex, block, fieldRef, reason: "not_requested", fill: -1 });
    }
    return { ...row, vector, missingMode };
  });
}

export function createRustCallRelationScorer(file: string, requestRef: string,
  { thresholds, tensors }: Awaited<ReturnType<typeof loadRustCallRelationModel>>, remainingReads: () => number) {
  const goalRef = requestRef + ":goal";
  const scopeRef = JSON.stringify([file, ["crate"]]);
  const modelSelections: { context: Scope; vectors: ReturnType<typeof encodeUnifiedCandidateGroup>; selected: Choice | null;
    rawScores: { candidateRef: string; score: number }[]; reason: string | null; relation: Relation | null }[] = [];

  function choose(options: readonly Choice[], subject: string, state: StepState | null, relation: Relation | null = null) {
    const stepId = requestRef + ":step:" + modelSelections.length;
    const contextEvidence: Scope["state"]["evidence"] = !state?.receipt ? [] : [{ evidenceRef: state.receipt,
      typeStep: "syntax", scopeRef, observedRevision: 1, resultRef: state.observationRef ?? null }];
    const evidenceRefs = contextEvidence.map(evidence => evidence.evidenceRef);
    const relatedFacts = relation ? [subject, relation.target.ref] : [];
    const candidates: Candidate[] = options.map(choice => ({ candidateRef: stepId + ":" + choice, goalRef, skillRef,
      candidateKind: choice.startsWith("judge=") ? "relation" : choice === "observe" ? "action" : "control",
      optionSemantics: choice, arguments: [], targetRef: relation?.target.ref ?? subject,
      bindingProjection: null, edgeRef: null, parameterProjection: [], evidenceRefs }));
    const context: Scope = {
      contextId: stepId, requestRef, stepId, route, inputSchema: "nnanything.unified-step.v1",
      goal: { goalRef, kind: "verify", targetRef: file,
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      skills: [{ skillRef, skillKey: "rust:source-read", contractVersion: "1", semanticClass: "observe",
        parameterSchema: { schemaVersion: "1", parameters: [] }, capabilities: [], effects: ["read_only"],
        executorRef: "rustc_ast_unpretty", ordering: "ordered" }],
      state: { stateRef: stepId, revision: state ? 1 : 0, objectRefs: relation ? relatedFacts : [subject],
        facts: relatedFacts.map((factRef, index) => ({ factRef,
          predicateRef: index === 0 ? "rust:call-path-syntax" : "rust:root-function-syntax",
          value: { state: "known", value: factRef, evidenceRefs }, evidence: contextEvidence })),
        evidence: contextEvidence, conflicts: [] },
      action: { previousActionRef: state ? skillRef : null, receiptRef: state?.receipt ?? null, outcome: state?.outcome ?? "none" },
      evaluation: { conditionStates: [], gaps: state?.gaps ?? [] },
      executionPolicy: { remainingBudget: { state: "known", value: remainingReads(), evidenceRefs },
        allowedEffects: ["read_only"], authorizationRevision: 0 },
      bindingEdges: [], bindingProjections: [], missingProjections: [],
      candidateGroup: { candidateGroupRef: stepId, enumeration: "complete", count: candidates.length, candidates },
    };
    const vectors = encodeRustCallRelationStep(context, thresholds, relation);
    const decision = scoreTsJsSymbolGroup(vectors, tensors);
    const selected = candidates.find(candidate => candidate.candidateRef === decision.selected?.candidateRef)?.optionSemantics as Choice | undefined;
    modelSelections.push({ context, vectors, selected: selected ?? null, rawScores: decision.scores, reason: decision.reason, relation });
    return { stepId, selected: selected ?? null, reason: decision.reason };
  }
  return { choose, modelSelections };
}

export function verifyRetainedRustCall(body: Body, call: Call, target: RustTarget, receipt: string, selection: Choice | null) {
  const sameReceipt = call.sourceReceipt === receipt && body.caller?.sourceReceipt === receipt
    && target.sourceReceipt === receipt && call.bindings.every(binding => binding.sourceReceipt === receipt);
  const shadowed = call.bindings.some(binding => rustIdentifierName(binding.spelling) === rustIdentifierName(call.calleeSpelling));
  const expected = shadowed ? "judge=false" : "judge=true";
  return { accepted: sameReceipt && body.bodyCoverage === "complete" && selection === expected, expected };
}

export async function runRustCallRelation(repo: string, request: Request, packagePath: string | null, includeSource = false) {
  if (!packagePath) return rejectRustCallRelation(request, "MODEL_PACKAGE_REQUIRED", "model_load");
  const loaded = await loadRustCallRelationModel(packagePath).catch((error: unknown) => {
    if (error instanceof UnifiedModelPackageError && (error.code === MODEL_NOT_FOUND || error.code === MODEL_INCOMPATIBLE)) return error;
    throw error;
  });
  if (loaded instanceof UnifiedModelPackageError) return rejectRustCallRelation(request, loaded.code, "model_load");
  const { model } = loaded;
  const requestRef = randomUUID();
  const edges: Edge[] = [];
  const gaps: Disposition[] = [];
  const dispositions: Disposition[] = [];
  const depthLimits: Disposition[] = [];
  const admissions: Admission[] = [];
  const observations: Observation[] = [];
  const verifications: { verification: string; occurrence: string; selection: Choice | null; accepted: boolean; reasonCode: string | null }[] = [];
  const cachedBodies = new Map<string, Observation>();
  const { choose, modelSelections } = createRustCallRelationScorer(request.file, requestRef, loaded, () => readBudget - observations.length);
  let retainedSource: { receipt: string; repo: string; file: string; text: string } | null = null;
  let finalState: StepState | null = null;

  const first = choose(["observe", "DEFER"], request.file, null);
  let source: Awaited<ReturnType<typeof observeRustBodySyntax>> | null = null;
  if (first.selected === "observe") source = await observeRustBodySyntax(repo, request.file, (syntax, receipt, bytes, lines) => {
    if (includeSource) retainedSource = { receipt, repo, file: request.file, text: bytes.toString("utf8") };
    const { rootSymbols, ordinaryRootScope } = rustRootInventory(syntax);
    const targets: RustTarget[] = rootSymbols.map(symbol => ({ ref: JSON.stringify([symbol.file, symbol.declSpan]),
      symbol, sourceReceipt: receipt }));
    const sourceState: StepState = { receipt, outcome: "success", gaps: [] };
    finalState = sourceState;
    const byName = (name: string) => targets.filter(item => rustIdentifierName(item.symbol.name) === rustIdentifierName(name));
    const { point } = sourceRanges(bytes);
    const position = request.kind === "calls" && "position" in request.entry ? request.entry.position : null;
    const positionByte = position ? point(position.line, position.column) : undefined;
    const addGap = (subject: string, reasonCode: string) => gaps.push({ subject, reasonCode });
    if (!ordinaryRootScope) {
      addGap(request.file, "RUST_CALLER_SCOPE_UNASSESSED");
      finalState = { ...sourceState, outcome: "unknown", gaps: ["RUST_CALLER_SCOPE_UNASSESSED"] };
      return;
    }
    if (position && (positionByte === undefined || positionByte === bytes.length)) {
      addGap(request.file, "RUST_CALL_POSITION_OUTSIDE_SOURCE");
      return;
    }
    const eligible = request.kind === "references" ? byName(request.name) : "name" in request.entry ? byName(request.entry.name)
      : targets.filter(item => {
        if (positionByte === undefined) return false;
        const span = item.symbol.declSpan;
        const start = point(span.startLine, span.startCol);
        const end = point(span.endLine, span.endCol);
        return start !== undefined && end !== undefined && start <= positionByte && positionByte < end;
      });
    if (eligible.length !== 1) {
      if (eligible.length === 0) addGap(request.file, "RUST_CALL_TARGET_UNAVAILABLE");
      else for (const target of eligible) addGap(target.ref, "RUST_CALL_TARGET_AMBIGUOUS");
      return;
    }
    const [root] = eligible as [RustTarget];

    function canScore() {
      return modelSelections.length < groupBudget - 1;
    }
    function observe(target: RustTarget, selectedBy: string): Observation {
      const cached = cachedBodies.get(target.ref);
      const body = cached?.body ?? projectCalls(syntax, bytes, lines, target.symbol.name, receipt);
      const observed = { observationRef: requestRef + ":observation:" + observations.length, target, body,
        reusedFrom: cached?.observationRef ?? null, selectedBy };
      observations.push(observed);
      if (!cached) cachedBodies.set(target.ref, observed);
      if (body.bodyCoverage !== "complete") addGap(target.ref, body.reasonCode ?? "RUST_CALL_BODY_UNASSESSED");
      return observed;
    }

    function visit(target: RustTarget, depth: number, ancestors: readonly string[], from?: Edge) {
      if (observations.length >= readBudget || !canScore()) {
        addGap(from?.occurrence ?? target.ref, "RUST_CALL_BUDGET_LIMIT");
        return;
      }
      const admission: Admission | null = from
        ? { occurrence: from.occurrence, target, verification: from.verification, observationRef: null } : null;
      if (admission) admissions.push(admission);
      const chosen = request.kind === "calls" && depth === 0 && position === null
        ? first : choose(["observe", "DEFER"], target.ref, sourceState);
      if (chosen.selected !== "observe") {
        addGap(target.ref, chosen.reason ?? "RUST_MODEL_DEFERRED_OBSERVATION");
        return;
      }
      const observation = observe(target, chosen.stepId);
      if (admission) admission.observationRef = observation.observationRef;
      const { body } = observation;
      const caller = body.caller;
      finalState = { receipt, outcome: body.bodyCoverage === "complete" ? "success"
        : body.bodyCoverage === "partial" ? "partial" : "unknown",
        gaps: body.reasonCode ? [body.reasonCode] : [], observationRef: observation.observationRef };
      if (!caller) return;
      const anchored = request.kind === "calls" && depth === 0 && position !== null;
      const calls = anchored ? body.candidates.filter(call => positionByte !== undefined
        && call.calleePathSpan.startByte <= positionByte && positionByte < call.calleePathSpan.endByte) : body.candidates;
      if (anchored && calls.length !== 1) {
        addGap(target.ref, body.bodyCoverage !== "complete" ? "RUST_CALL_ANCHOR_UNASSESSED" : "RUST_CALL_ANCHOR_NOT_FOUND");
        return;
      }
      if (!calls.length && body.bodyCoverage === "complete") dispositions.push({ subject: target.ref, reasonCode: "RUST_CALL_BODY_EMPTY" });
      const accepted: Edge[] = [];
      for (const call of calls) {
        const occurrence = JSON.stringify([receipt, caller.declarationSpan.startByte, call.calleePathSpan.startByte, call.calleePathSpan.endByte]);
        if (request.kind === "references" && rustIdentifierName(call.calleeSpelling) !== rustIdentifierName(root.symbol.name)) {
          if (body.bodyCoverage === "complete") dispositions.push({ subject: occurrence, reasonCode: "RUST_CALL_OTHER_SPELLING" });
          continue;
        }
        const matches = request.kind === "references" ? [root] : byName(call.calleeSpelling);
        if (matches.length !== 1) {
          addGap(occurrence, matches.length ? "RUST_CALL_TARGET_AMBIGUOUS" : "RUST_CALL_UNRESOLVED_TARGET");
          continue;
        }
        if (!canScore()) {
          addGap(occurrence, "RUST_CALL_BUDGET_LIMIT");
          continue;
        }
        const candidate = matches[0]!;
        const choice = choose(rustCallRelationOptions, occurrence, finalState, { call, target: candidate });
        const verification = choice.stepId + ":verification";
        const { accepted: proved, expected } = verifyRetainedRustCall(body, call, candidate, receipt, choice.selected);
        const reasonCode = proved ? null : body.reasonCode ?? choice.reason ?? "RUST_CALL_RELATION_UNCONFIRMED";
        verifications.push({ verification, occurrence, selection: choice.selected, accepted: proved, reasonCode });
        if (!proved) addGap(occurrence, reasonCode ?? "RUST_CALL_RELATION_UNCONFIRMED");
        else if (expected === "judge=false") {
          if (request.kind === "calls") addGap(occurrence, "RUST_CALL_DYNAMIC_LOCAL");
          else dispositions.push({ subject: occurrence, reasonCode: "RUST_CALL_LOCAL_SHADOW" });
        } else {
          const edge = { occurrence, caller, call, target: candidate, depth: depth + 1, decision: choice.stepId, verification,
            observationRef: observation.observationRef };
          edges.push(edge);
          accepted.push(edge);
        }
      }
      if (request.kind !== "calls") return;
      for (const edge of accepted) {
        const step = { subject: edge.occurrence, decision: edge.decision, observationRef: edge.observationRef };
        if (ancestors.includes(edge.target.ref) || edge.target.ref === target.ref) {
          dispositions.push({ ...step, reasonCode: "RUST_CALL_CYCLE" });
        } else if (edge.depth === request.maxDepth) {
          depthLimits.push({ ...step, reasonCode: "RUST_CALL_DEPTH_LIMIT" });
        } else visit(edge.target, edge.depth, [...ancestors, target.ref], edge);
      }
    }

    if (request.kind === "references") {
      for (const target of targets) visit(target, 0, []);
    } else visit(root, 0, []);
  });
  else gaps.push({ subject: request.file, reasonCode: first.reason ?? "RUST_MODEL_DEFERRED_READ" });

  if (source && source.status !== "observed") gaps.unshift({ subject: request.file, reasonCode: source.reasonCode });
  const fresh = source?.status === "observed";
  const publishedGaps = fresh ? gaps : gaps.slice(0, 1);
  const terminalGaps = [...new Set(publishedGaps.map(gap => gap.reasonCode))];
  const lastBody = finalState as StepState | null;
  const terminalState: StepState | null = !fresh ? { receipt: null, outcome: "unknown", gaps: terminalGaps }
    : terminalGaps.length ? { ...lastBody, receipt: lastBody?.receipt ?? null,
      outcome: lastBody?.observationRef && lastBody.outcome !== "unknown" ? "partial" : "unknown", gaps: terminalGaps }
      : lastBody;
  const terminal = choose(fresh && gaps.length === 0 ? ["RETURN", "DEFER"] : ["DEFER"], request.file, terminalState);
  const complete = fresh && gaps.length === 0 && terminal.selected === "RETURN";
  const consumed = fresh ? edges : [];
  const stop = complete ? null : gaps[0]?.reasonCode ?? terminal.reason ?? "RUST_MODEL_DEFERRED_COMPLETION";
  return { schema, request, model, status: complete ? "achieved" : "incomplete", reasonCode: stop,
    outcome: complete ? consumed.length ? depthLimits.length ? "bounded_prefix" : "witnessed_match" : "scope_exhausted_no_match" : null,
    edges: request.kind === "calls" ? consumed : [], references: request.kind === "references" ? consumed : [],
    coverage: { complete, gaps: publishedGaps,
      dispositions: fresh ? dispositions : [], depthLimits: fresh ? depthLimits : [],
      transitiveCoverage: !fresh || !complete ? "unassessed" : depthLimits.length ? "unassessed_limit" : "complete" },
    modelSelections,
    trace: { ...source?.trace, stoppedAt: stop ?? "verified_completion", reads: source?.trace.reads ?? [],
      ...(fresh && retainedSource ? { retainedSource } : {}),
      validSource: fresh, observations, verifications, admissions, terminal: terminal.selected } };
}
