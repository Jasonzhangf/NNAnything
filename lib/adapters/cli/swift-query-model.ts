import { randomUUID } from "node:crypto";
import { encodeUnifiedCandidateGroup, type Candidate, type EncoderMissingMode, type EvidenceProjection, type FeatureThresholds, type SkillDescriptor,
  type StepContext } from "../../training/unified-encoder.js";
import { loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, SWIFT_QUERY_AMBIGUITY_VERSION, SWIFT_QUERY_DIAGNOSTIC_VERSION, SWIFT_QUERY_ENCODER_VERSION,
  SWIFT_QUERY_CONTRAST_ENCODER_VERSION, SWIFT_QUERY_CONTRAST_TRAINED_VERSION, SWIFT_QUERY_MODEL_ID, SWIFT_QUERY_TRAINED_VERSION,
  UnifiedModelPackageError } from "../../training/unified-model-package.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile } from "../../training/unified-thresholds.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";
import { projectSwiftSpan, swiftAnchor, withSwiftSource, type SwiftCall, type SwiftEvent, type SwiftFunction, type SwiftSource } from "./swift-query-source.js";

type Scope = { repo: string; file: string };
export type SwiftQuery = Scope & (
  { operation: "declaration" | "references"; name: string } |
  { operation: "calls"; position: { line: number; column: number }; maxDepth: 1 | 2 } |
  { operation: "origin" | "sink"; position: { line: number; column: number }; maxDepth: 1 }
);
type Stage = "read" | "declaration" | "scan" | "relation" | "value" | "terminal";
type Option = { ref: string; kind: "read" | "scan" | "propose" | "ABSENT" | "RETURN" | "DEFER";
  nameMatch?: boolean; labelMatch?: boolean; direction?: boolean; distance?: number };
type Features = { operation: SwiftQuery["operation"]; stage: Stage; depth: number; closed: boolean;
  visibleMatches: number | null; options: Option[] };
type Decision = { context: StepContext; features: Features; vectors: ReturnType<typeof encodeSwiftQueryGroup>;
  rawScores: { candidateRef: string; score: number }[]; stepRef: string; previousStepRef: string | null;
  selected: string | null; reason: string | null };
type Outcome = { closed: boolean; reason: string | null; declarations: object[]; edges: object[] };
const schema = "nnanything.nn-code.swift-source-query.v1";
const route = { domain: "swift", decisionKind: "R" } as const;
const modes = ["declaration", "references", "calls", "origin", "sink"] as const;
const stages = ["read", "declaration", "scan", "relation", "value", "terminal"] as const;
const kinds = ["read", "scan", "propose", "ABSENT", "RETURN", "DEFER"] as const;
const skills = stages.map((stage): SkillDescriptor => ({
  skillRef: `swift.query.${stage}`, skillKey: `swift.query.${stage}`, contractVersion: "1",
  semanticClass: stage === "terminal" ? "return_control" : stage === "read" || stage === "scan" ? "observe" : "verify",
  executorRef: stage === "terminal" ? "swift_query_coverage" : "swift_retained_source",
  effects: stage === "terminal" ? ["control"] : ["read_only"], capabilities: [], ordering: "ordered",
  parameterSchema: { schemaVersion: "1", parameters: [] },
}));
const defer = { ref: "DEFER", kind: "DEFER" } as const;
const declRef = (item: SwiftFunction) => `decl@${item.token.span.startByte}`;
const eventRef = (item: SwiftEvent) => `${item.role}@${item.token.span.startByte}`;

export function rejectSwiftQuery(request: SwiftQuery, reasonCode: string, stoppedAt = "request") {
  return { schema, request, status: "rejected" as const, reasonCode, declarations: [], edges: [], modelSelections: [],
    trace: { stoppedAt, reads: [], coverage: "unobserved" } };
}

export function encodeSwiftQueryGroup(context: StepContext, thresholds: FeatureThresholds, features: Features) {
  return encodeUnifiedCandidateGroup(context, thresholds).map((row, index) => {
    const vector = [...row.vector];
    const option = features.options[index]!;
    const values: (number | undefined)[] = [
      ...stages.map(stage => Number(stage === features.stage)),
      ...modes.map(mode => Number(mode === features.operation)),
      ...kinds.map(kind => Number(kind === option.kind)),
      features.depth - 1, Number(features.closed), features.visibleMatches === null ? undefined : Math.min(features.visibleMatches, 3) / 3,
      option.nameMatch === undefined ? undefined : Number(option.nameMatch),
      option.labelMatch === undefined ? undefined : Number(option.labelMatch),
      option.direction === undefined ? undefined : Number(option.direction),
      option.distance === undefined ? undefined : 1 / (1 + option.distance),
    ];
    const startSlot = 22;
    const missingMode = row.missingMode.filter(item => item.slotIndex < startSlot || item.slotIndex >= startSlot + values.length);
    for (const [index, value] of values.entries()) {
      const slotIndex = startSlot + index;
      vector[slotIndex] = value ?? -1;
      if (value === undefined) missingMode.push({ slotIndex, block: `G${Math.floor(slotIndex / 8)}` as EncoderMissingMode["block"],
        fieldRef: `swift.query.slot.${slotIndex}`, reason: "not_requested", fill: -1 });
    }
    for (const [slotIndex, block, fieldRef] of [
      [46, "G5", "x[46].matchingKind"],
      [61, "G7", "x[61].matchingModule"],
      [62, "G7", "x[62].matchingDeclaration"],
    ] as const) {
      if (vector[slotIndex] === -1) missingMode.push({ slotIndex, block, fieldRef, reason: "not_requested", fill: -1 });
    }
    const namedStage = features.stage === "declaration" || features.stage === "relation";
    if (thresholds.encoderVersion === SWIFT_QUERY_CONTRAST_ENCODER_VERSION && namedStage && features.visibleMatches !== null) {
      vector[46] = Number(features.visibleMatches > 1);
      return { ...row, vector, missingMode: missingMode.filter(item => item.slotIndex !== 46) };
    }
    return { ...row, vector, missingMode };
  });
}

export async function loadSwiftQueryPackage(packagePath: string) {
  const loaded = await loadUnifiedModelPackageFromFile(packagePath);
  const { modelId, version, encoderVersion, route: modelRoute, calibration, adoption } = loaded.package;
  const model = { modelId, version, encoderVersion, route: modelRoute, calibration, adoption, packageRef: loaded.packagePath,
    diagnostic: version === SWIFT_QUERY_DIAGNOSTIC_VERSION };
  const incompatible = (message: string) => new UnifiedModelPackageError(MODEL_INCOMPATIBLE, message, { model });
  const versions = encoderVersion === SWIFT_QUERY_CONTRAST_ENCODER_VERSION
    ? [SWIFT_QUERY_DIAGNOSTIC_VERSION, SWIFT_QUERY_CONTRAST_TRAINED_VERSION]
    : [SWIFT_QUERY_DIAGNOSTIC_VERSION, SWIFT_QUERY_TRAINED_VERSION, SWIFT_QUERY_AMBIGUITY_VERSION];
  if (modelId !== SWIFT_QUERY_MODEL_ID || ![SWIFT_QUERY_ENCODER_VERSION, SWIFT_QUERY_CONTRAST_ENCODER_VERSION].includes(encoderVersion)
    || modelRoute.domain !== "swift" || modelRoute.decisionKind !== "R"
    || !versions.includes(version)
    || calibration !== "uncalibrated" || adoption !== "not_applied") {
    throw incompatible("expected the Swift source-query R model");
  }
  const [thresholds] = await Promise.all([
    loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath, encoderVersion),
    loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath),
  ]).catch(error => { throw incompatible(String(error.message ?? error)); });
  if (thresholds.route !== "swift/R") throw incompatible("Swift thresholds use another route");
  return { model, thresholds, tensors: loaded.bind().tensors };
}

export async function runSwiftQuery(request: SwiftQuery, packagePath: string) {
  const { model, thresholds, tensors } = await loadSwiftQueryPackage(packagePath);
  const requestRef = randomUUID();
  const evidence: EvidenceProjection[] = [];
  const decisions: Decision[] = [];
  let previousAction: StepContext["action"] = { previousActionRef: null, receiptRef: null, outcome: "none" };
  const outcome: Outcome = { closed: false, reason: null, declarations: [], edges: [] };
  const scans: { target: string; sites: object[]; receipt: string; complete: boolean }[] = [];
  const attempts: { stepRef: string; proposed: string; receipt: string; reason: string | null }[] = [];
  function score(features: Features): Decision {
    const stepRef = `${requestRef}:step:${decisions.length}`;
    const goalRef = `${requestRef}:goal`;
    const skillRef = `swift.query.${features.stage}`;
    const candidates: Candidate[] = features.options.map(option => ({
      candidateRef: option.ref, goalRef, skillRef, optionSemantics: option.kind,
      candidateKind: ["RETURN", "DEFER", "ABSENT"].includes(option.kind) ? "control" : "action",
      targetRef: option.ref, arguments: [], bindingProjection: null, edgeRef: null, parameterProjection: [],
      evidenceRefs: evidence.map(item => item.evidenceRef),
    }));
    const context: StepContext = {
      contextId: stepRef, requestRef, stepId: stepRef, route, inputSchema: "nnanything.unified-step.v1",
      goal: { goalRef, kind: "verify", targetRef: request.file,
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      state: { stateRef: stepRef, revision: evidence.length, facts: [], objectRefs: [request.file], evidence: [...evidence], conflicts: [] },
      action: previousAction, evaluation: { conditionStates: features.stage === "terminal" ? [{
        conditionRef: "swift.query.scope-closed", state: features.closed ? "satisfied" : "unsatisfied", evidence: [...evidence],
      }] : [], gaps: [] },
      skills, candidateGroup: { candidateGroupRef: stepRef, count: candidates.length, enumeration: "complete", candidates },
      executionPolicy: { remainingBudget: { state: "known", value: Math.max(0, 512 - decisions.length), evidenceRefs: [] },
        allowedEffects: ["read_only", "control"], authorizationRevision: 0 },
      missingProjections: [], bindingProjections: [], bindingEdges: [],
    };
    const vectors = encodeSwiftQueryGroup(context, thresholds, features);
    const scored = scoreTsJsSymbolGroup(vectors, tensors);
    return { context, features, vectors, rawScores: scored.scores, stepRef,
      previousStepRef: decisions.at(-1)?.stepRef ?? null, selected: scored.selected?.candidateRef ?? null, reason: scored.reason };
  }
  function choose(stage: Stage, options: Option[], visibleMatches: number | null = null, depth = 1) {
    const scored = score({ stage, operation: request.operation, depth, closed: outcome.closed, visibleMatches, options: [...options, defer] });
    decisions.push(scored);
    previousAction = { previousActionRef: `swift.query.${stage}`, receiptRef: null, outcome: "none" };
    return scored;
  }
  function record(receipt: string, effect: "success" | "failed" | "partial", kind: "syntax" | "receipt", resultRef: string | null = null) {
    evidence.push({ evidenceRef: receipt, typeStep: kind, scopeRef: request.file, observedRevision: evidence.length + 1, resultRef });
    previousAction = { ...previousAction, receiptRef: receipt, outcome: effect };
  }
  async function verify(source: SwiftSource, decision: Decision,
    check: (proof: NonNullable<Awaited<ReturnType<SwiftSource["proof"]>>["verified"]>) => string | null) {
    if (decision.selected === null || decision.selected === "DEFER") return decision.reason ?? "SWIFT_MODEL_DEFERRED";
    const { verified, reason } = await source.proof();
    const failure = verified ? check(verified) : reason ?? "SWIFT_COMPILER_EVIDENCE_UNOBSERVED";
    const receipt = `${decision.stepRef}:verification`;
    attempts.push({ receipt, proposed: decision.selected, reason: failure, stepRef: decision.stepRef });
    record(receipt, failure === null ? "success" : "failed", "receipt", decision.selected);
    return failure;
  }
  const opened = choose("read", [{ ref: "read", kind: "read" }]);
  const common = { schema, request, model, modelSelections: decisions };
  if (opened.selected !== "read") {
    return { ...common, status: "incomplete", reasonCode: opened.reason ?? "SWIFT_MODEL_DEFERRED", declarations: [], edges: [],
      trace: { stoppedAt: "source_select", reads: [], scans, attempts, coverage: "unobserved" } };
  }
  const observed = await withSwiftSource(request.repo, request.file, async source => {
    const { bytes, inventory } = source;
    const functions = inventory.functions;
    const project = (span: SwiftFunction["body"]) => projectSwiftSpan(bytes, span);
    const declaration = (fn: SwiftFunction) => ({ name: fn.token.name, spelling: fn.token.spelling,
      nameSpan: project(fn.token.span), declarationSpan: project(fn.declaration) });
    const publishCall = (caller: SwiftFunction, call: SwiftCall, target: SwiftFunction, depth: number) => {
      outcome.edges.push({ caller: declaration(caller), callSite: project(call.callee!.span), expression: project(call.expression),
        target: declaration(target), depth });
    };
    record(source.receipt, inventory.barriers.length === 0 ? "success" : "partial", "syntax");
    const bindCall = async (call: SwiftCall, depth: number) => {
      const options = functions.map((fn): Option => ({ ref: declRef(fn), kind: "propose",
        nameMatch: fn.token.name === call.callee?.name,
        labelMatch: fn.labels.length === call.labels.length && fn.labels.every((label, index) => label === call.labels[index]),
      }));
      const count = options.filter(option => option.nameMatch && option.labelMatch).length;
      const selected = choose("relation", options, count, depth);
      const target = functions.find(item => declRef(item) === selected.selected);
      const reason = await verify(source, selected, proof => {
        if (!call.callee || !target || count !== 1) return "SWIFT_CALL_BINDING_AMBIGUOUS";
        const binding = proof.reference(call.callee.span.startByte);
        if (binding?.offset !== target.token.span.startByte) return "SWIFT_CALL_PROPOSAL_UNVERIFIED";
        return binding.directCall ? null : "SWIFT_CALLER_SCOPE_UNVERIFIED";
      });
      return { target, reason };
    };
    const scan = (fn: SwiftFunction, depth: number) => {
      const requested = choose("scan", [{ ref: "scan", kind: "scan" }], null, depth);
      if (requested.selected !== "scan") return { observed: false, reason: requested.reason ?? "SWIFT_BODY_SCAN_DEFERRED" };
      const receipt = `${requested.stepRef}:scan`;
      const reason = fn.openCallCoverage ? "SWIFT_BODY_COVERAGE_UNVERIFIED" : null;
      const complete = reason === null;
      scans.push({ target: declRef(fn), sites: fn.calls.map(call => project(call.expression)), receipt, complete });
      record(receipt, complete ? "success" : "partial", "syntax", declRef(fn));
      return { observed: true, reason };
    };

    if (inventory.barriers.length > 0) {
      outcome.reason = inventory.barriers[0]!;
    } else if ("name" in request) {
      const matching = functions.filter(fn => fn.token.name === request.name);
      const proposed = choose("declaration", [...functions.map((fn): Option => ({
        ref: declRef(fn), kind: "propose", nameMatch: fn.token.name === request.name,
      })), { ref: "ABSENT", kind: "ABSENT" }], matching.length);
      const root = matching.length === 1 && declRef(matching[0]!) === proposed.selected ? matching[0]! : null;
      outcome.reason = await verify(source, proposed, () => {
        if (proposed.selected === "ABSENT" && matching.length === 0 || root) return null;
        return matching.length > 1 ? "SWIFT_DECLARATION_AMBIGUOUS" : "SWIFT_DECLARATION_PROPOSAL_UNVERIFIED";
      });
      if (outcome.reason === null && root) {
        outcome.declarations.push(declaration(root));
        if (request.operation === "references") {
          for (const fn of functions) {
            const scanned = scan(fn, 1);
            outcome.reason ??= scanned.reason;
            if (!scanned.observed) continue;
            for (const call of fn.calls) {
              const bound = await bindCall(call, 1);
              outcome.reason ??= bound.reason;
              if (!bound.reason && bound.target === root) publishCall(fn, call, root, 1);
            }
          }
        }
      }
    } else {
      const anchor = swiftAnchor(bytes, request.position);
      const owner = anchor === null ? undefined : functions.find(fn => fn.body.startByte <= anchor && anchor < fn.body.endByte);
      if (!owner || anchor === null) {
        outcome.reason = "SWIFT_ANCHOR_UNOBSERVED";
      } else if (request.operation === "calls") {
        const call = owner.calls.find(item => item.callee && item.callee.span.startByte <= anchor && anchor < item.callee.span.endByte);
        if (!call) outcome.reason = "SWIFT_CALL_ANCHOR_UNVERIFIED";
        else {
          const first = await bindCall(call, 1);
          outcome.reason = first.reason;
          if (first.target && first.reason === null) {
            publishCall(owner, call, first.target, 1);
            if (request.maxDepth === 2) {
              const fn = first.target;
              outcome.reason = scan(fn, 2).reason;
              if (!outcome.reason && fn.calls.length > 1) outcome.reason = "SWIFT_BODY_MULTIPLE_CALL_SITES";
              else if (!outcome.reason && fn.calls[0]) {
                if (fn === owner) outcome.reason = "SWIFT_RECURSION_UNRESOLVED";
                else {
                  const next = await bindCall(fn.calls[0], 2);
                  outcome.reason = next.reason;
                  if (next.target && next.reason === null) {
                    if (next.target === owner || next.target === fn) outcome.reason = "SWIFT_RECURSION_UNRESOLVED";
                    else publishCall(fn, fn.calls[0], next.target, 2);
                  }
                }
              }
            }
          }
        }
      } else {
        const events = owner.events;
        const origin = request.operation === "origin";
        const anchorIndex = events.findIndex(event => (event.role === "read") === origin
          && event.token.span.startByte <= anchor && anchor < event.token.span.endByte);
        const selectedEvent = events[anchorIndex];
        if (!selectedEvent) outcome.reason = "SWIFT_VALUE_ANCHOR_UNOBSERVED";
        else {
          const roleMatches = (event: SwiftEvent) => (event.role === "read") !== origin;
          const ordered = events.map((event, index) => ({ event, index })).filter(item => roleMatches(item.event));
          const inDirection = (index: number) => origin ? index < anchorIndex : index > anchorIndex;
          const distance = (index: number) => ordered.filter(item => item.event.token.name === selectedEvent.token.name
            && item.index > Math.min(index, anchorIndex) && item.index < Math.max(index, anchorIndex)).length;
          const options = ordered.map(({ event, index }): Option => ({ ref: eventRef(event), kind: "propose",
            nameMatch: event.token.name === selectedEvent.token.name,
            direction: inDirection(index), ...(inDirection(index) ? { distance: distance(index) } : {}),
          }));
          const proposed = choose("value", options, options.filter(item => item.nameMatch && item.direction).length);
          const chosen = ordered.find(item => eventRef(item.event) === proposed.selected);
          outcome.reason = await verify(source, proposed, proof => {
            if (!chosen || !inDirection(chosen.index)) return "SWIFT_VALUE_DIRECTION_UNPROVEN";
            const identity = (event: SwiftEvent) => event.role === "initialize" ? event.token.span.startByte
              : proof.reference(event.token.span.startByte)?.offset;
            const a = identity(selectedEvent);
            const endAt = Math.max(selectedEvent.expression.endByte, chosen.event.expression.endByte);
            const prefix = events.slice(0, Math.max(anchorIndex, chosen.index) + 1);
            const incompletePrefix = prefix.some(event => {
              const target = identity(event);
              if (event.role !== "read") return target === undefined || !proof.integers.has(target);
              const read = proof.reference(event.token.span.startByte);
              return !read || !["Int", "@lvalue Int"].includes(read.type);
            });
            if (a === undefined || identity(chosen.event) !== a || !proof.integers.has(a)
              || incompletePrefix || owner.valueBarriers.some(barrier => barrier < endAt)) return "SWIFT_VALUE_PREFIX_UNVERIFIED";
            const between = events.slice(Math.min(anchorIndex, chosen.index) + 1, Math.max(anchorIndex, chosen.index));
            if (between.some(event => identity(event) === a && (event.role !== "read" || !origin))) {
              return "SWIFT_VALUE_INTERVENING_EVENT";
            }
            return null;
          });
          if (chosen && outcome.reason === null) {
            const span = (event: SwiftEvent) => ({ role: event.role, token: project(event.token.span), expression: project(event.expression) });
            outcome.edges.push({ file: request.file, name: selectedEvent.token.name, write: span(origin ? chosen.event : selectedEvent),
              read: span(origin ? selectedEvent : chosen.event), depth: 1 });
          }
        }
      }
    }
    outcome.closed = outcome.reason === null;
    const terminal = choose("terminal", [{ ref: "RETURN", kind: "RETURN" }]);
    if (terminal.selected !== "RETURN") outcome.reason ??= terminal.reason ?? "SWIFT_MODEL_DEFERRED";
    return outcome;
  });
  const result = observed.result;
  const achieved = result !== null && result.closed && result.reason === null;
  const edges = result?.edges ?? [];
  const declarations = result?.declarations ?? [];
  const status = achieved ? "achieved" : edges.length || declarations.length ? "partial" : "incomplete";
  return { ...common, status, declarations, edges, reasonCode: observed.reason ?? result?.reason ?? null,
    outcome: achieved ? declarations.length || edges.length ? "found" : "not_found" : "insufficient_evidence",
    trace: { reads: observed.reads, parser: observed.parser, compiler: observed.compiler, scans, attempts,
      stoppedAt: observed.stoppedAt, coverage: achieved ? "complete" : status } };
}
