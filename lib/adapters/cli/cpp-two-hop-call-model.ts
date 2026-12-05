import { randomUUID } from "node:crypto";
import { type Candidate, type EvidenceProjection, type FeatureThresholds, type SkillDescriptor, type StepContext } from "../../training/unified-encoder.js";
import { CPP_TWO_HOP_DIAGNOSTIC_VERSION, CPP_TWO_HOP_ENCODER_VERSION, CPP_TWO_HOP_FROZEN_VERSION, CPP_TWO_HOP_MODEL_ID,
  CPP_TWO_HOP_TRAINED_VERSION } from "../../training/unified-model-package.js";
import { encodeCppDirectCallGroup } from "./cpp-direct-call-model.js";
import { observeCppDirectCall, scanCppDirectCallBody } from "./cpp-direct-call-observation.js";
import { loadCppQueryPackage } from "./cpp-query-package.js";
import { readCppSource, type CppFunctionObservation } from "./cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Position = { line: number; column: number };
type Request = { repo: string; file: string; position: Position; maxDepth: 2 };
type Source = Parameters<Parameters<typeof readCppSource>[3]>[0];
type Observation = ReturnType<typeof observeCppDirectCall>;
type Stage = "observe" | "select" | "scan" | "terminal";
type BodyScan = ReturnType<typeof scanCppDirectCallBody> & { receipt: string; sourceReceipt: string; firstAttestation: string };
type Attestation = { target: CppFunctionObservation; receipt: string; reason: string | null };
type Attempt = { depth: 1 | 2; observation: Omit<Observation, "verify">; attestation: Attestation | null; reason: string | null };

const schema = "nnanything.nn-code.cpp-direct-call-two-hop.v1";
const route = { domain: "cpp", decisionKind: "R" } as const;
const skills = ([
  ["observe", "observe", "retained_clang_ast", "read_only"],
  ["select", "verify", "same_source_direct_call", "read_only"],
  ["scan", "observe", "retained_call_body_census", "read_only"],
  ["terminal", "return_control", "two_hop_attestation", "control"],
] as const).map(([stage, semanticClass, executorRef, effect]): SkillDescriptor => ({
  skillRef: `cpp.two-hop.${stage}`, skillKey: `cpp.two-hop.${stage}`, contractVersion: "1",
  semanticClass, executorRef, effects: [effect], capabilities: [], ordering: "ordered",
  parameterSchema: { schemaVersion: "1", parameters: [] },
}));

export function rejectCppTwoHopCall(request: Request, reasonCode: string, stoppedAt = "request") {
  return { schema, request, status: "rejected" as const, reasonCode, edges: [], modelSelections: [],
    trace: { stoppedAt, reads: [], coverage: "unobserved" } };
}

export function encodeCppTwoHopCallGroup(context: StepContext, thresholds: FeatureThresholds,
  observation: Pick<Observation, "callee" | "candidates"> | null, stage: Stage, depth: number, scan: BodyScan | null) {
  return encodeCppDirectCallGroup(context, thresholds, observation).map(row => {
    const vector = [...row.vector];
    vector[15] = depth - 1;
    vector[55] = stage === "scan" ? 1 : 0;
    if (!scan) return { ...row, vector };
    vector[62] = scan.barriers.length ? 3 : Math.min(2, scan.sites.length);
    return { ...row, vector, missingMode: row.missingMode.filter(item => item.slotIndex !== 62) };
  });
}

export async function runCppTwoHopCall(request: Request, packagePath: string) {
  const { model, thresholds, tensors } = await loadCppQueryPackage(packagePath, CPP_TWO_HOP_MODEL_ID, CPP_TWO_HOP_ENCODER_VERSION,
    CPP_TWO_HOP_DIAGNOSTIC_VERSION, [CPP_TWO_HOP_FROZEN_VERSION, CPP_TWO_HOP_TRAINED_VERSION]);
  const requestRef = randomUUID();
  const goalRef = `${requestRef}:goal`;
  const evidence: EvidenceProjection[] = [];
  const modelSelections: { stage: Stage; depth: number; stepRef: string; previousStepRef: string | null; receipt: string | null;
    context: StepContext; vectors: ReturnType<typeof encodeCppDirectCallGroup>; rawScores: { candidateRef: string; score: number }[];
    selected: string | null; reason: string | null }[] = [];
  const common = { schema, request, model, modelSelections };
  let scan: BodyScan | null = null;
  const attempts: Attempt[] = [];
  let action: StepContext["action"] = { previousActionRef: null, receiptRef: null, outcome: "none" };

  function recordAction(receipt: string, typeStep: EvidenceProjection["typeStep"],
    outcome: "success" | "partial" | "failed", resultRef: string | null = null) {
    evidence.push({ evidenceRef: receipt, typeStep, scopeRef: request.file, observedRevision: evidence.length + 1, resultRef });
    action = { ...action, receiptRef: receipt, outcome };
  }

  function choose(stage: Stage, options: readonly string[], depth: 1 | 2,
    observation: Pick<Observation, "callee" | "candidates"> | null = null, covered = false) {
    const stepRef = `${requestRef}:step:${modelSelections.length}`;
    const previous = modelSelections.at(-1);
    const skillRef = `cpp.two-hop.${stage}`;
    const candidates: Candidate[] = options.map(option => ({
      candidateRef: option, goalRef, skillRef, optionSemantics: option.startsWith("decl@") ? "advance" : option,
      candidateKind: option === "RETURN" || option === "DEFER" ? "control" : "action",
      targetRef: option === "SCAN_BODY" ? evidence.at(-1)?.resultRef ?? request.file
        : option.startsWith("decl@") ? option : request.file, arguments: [], bindingProjection: null,
      edgeRef: null, parameterProjection: [], evidenceRefs: evidence.map(item => item.evidenceRef),
    }));
    const remaining = stage === "terminal" ? 0 : stage === "scan" ? 1 : stage === "observe" ? 3 : 3 - depth;
    const context: StepContext = {
      contextId: stepRef, requestRef, stepId: stepRef, route, inputSchema: "nnanything.unified-step.v1",
      goal: { goalRef, kind: "verify", targetRef: `${request.file}:${request.position.line}:${request.position.column}`,
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      state: { stateRef: stepRef, revision: evidence.length, facts: [], objectRefs: [request.file], evidence: [...evidence], conflicts: [] },
      action,
      evaluation: { conditionStates: stage === "terminal" ? [{ conditionRef: "cpp.two-hop.scope-closed",
        state: covered ? "satisfied" : "unsatisfied", evidence: [...evidence] }] : [], gaps: [] },
      skills, candidateGroup: { candidateGroupRef: stepRef, count: candidates.length, enumeration: "complete", candidates },
      executionPolicy: { remainingBudget: { state: "known", value: remaining, evidenceRefs: evidence.map(item => item.evidenceRef) },
        allowedEffects: ["read_only", "control"], authorizationRevision: 0 },
      missingProjections: [], bindingProjections: [], bindingEdges: [],
    };
    const vectors = encodeCppTwoHopCallGroup(context, thresholds, observation, stage, depth, scan);
    const decision = scoreTsJsSymbolGroup(vectors, tensors);
    const record = { stage, depth, stepRef, previousStepRef: previous?.stepRef ?? null, receipt: action.receiptRef, context, vectors,
      rawScores: decision.scores, selected: decision.selected?.candidateRef ?? null, reason: decision.reason };
    modelSelections.push(record);
    action = { previousActionRef: skillRef, receiptRef: null, outcome: "none" };
    return record;
  }

  function attempt(source: Source, position: Position, depth: 1 | 2) {
    const { verify, ...observation } = observeCppDirectCall(source, position);
    const select = choose("select", [...observation.candidates.map(candidate => candidate.ref), "DEFER"], depth, observation);
    const target = observation.candidates.find(candidate => candidate.ref === select.selected);
    const attestation = target ? { target, receipt: `${select.stepRef}:attestation`,
      reason: verify ? verify(target) : observation.reason } : null;
    if (attestation) recordAction(attestation.receipt, "receipt", attestation.reason === null ? "success" : "failed", attestation.target.ref);
    const reason = observation.reason ?? select.reason ?? attestation?.reason ?? (attestation ? null : "CPP_CALL_MODEL_DEFERRED");
    attempts.push({ depth, observation, attestation, reason });
    return { attestation, reason };
  }

  const opened = choose("observe", ["observe", "DEFER"], 1);
  if (opened.selected !== "observe") return { ...common, status: "incomplete" as const, reasonCode: opened.reason ?? "CPP_MODEL_DEFERRED",
    edges: [], trace: { stoppedAt: "source_select", coverage: "unobserved", reads: [] } };
  const traversal = { covered: false, returned: false, reason: null as string | null };
  const scanned = await readCppSource(request.repo, request.file, "direct-call", source => {
    recordAction(source.receipt, "syntax", "success");
    const first = attempt(source, request.position, 1);
    traversal.reason = first.reason;
    if (first.attestation && first.reason === null) {
      const requested = choose("scan", ["SCAN_BODY", "DEFER"], 2);
      traversal.reason = requested.reason ?? (requested.selected === "SCAN_BODY" ? null : "CPP_BODY_SCAN_DEFERRED");
      if (requested.selected === "SCAN_BODY") {
        scan = { ...scanCppDirectCallBody(source, first.attestation.target), receipt: `${requested.stepRef}:scan`,
          sourceReceipt: source.receipt, firstAttestation: first.attestation.receipt };
        recordAction(scan.receipt, "syntax", scan.barriers.length > 0 ? "partial" : "success", first.attestation.target.ref);
        if (scan.barriers.length) traversal.reason = "CPP_BODY_COVERAGE_UNVERIFIED";
        else if (scan.sites.length > 1) traversal.reason = "CPP_BODY_MULTIPLE_CALL_SITES";
        else if (scan.sites.length === 0) traversal.covered = true;
        else {
          const site = scan.sites[0]!.token;
          const second = attempt(source, { line: site.startLine, column: site.startColumn }, 2);
          traversal.reason = second.reason;
          traversal.covered = second.reason === null;
        }
      }
    }
    const stop = choose("terminal", ["RETURN", "DEFER"], attempts.length === 1 && first.reason !== null ? 1 : 2, null, traversal.covered);
    traversal.returned = stop.selected === "RETURN";
    traversal.reason ??= stop.reason ?? (traversal.returned ? null : "CPP_MODEL_DEFERRED");
  });
  const trace: { reads: typeof scanned.reads; compiler: typeof scanned.compiler; attempts: Attempt[]; scan: BodyScan | null } = {
    reads: scanned.reads, compiler: scanned.compiler, attempts, scan,
  };
  if (scanned.status !== "observed") return { ...common, status: "incomplete" as const, reasonCode: scanned.reason, edges: [],
    trace: { ...trace, stoppedAt: scanned.stoppedAt, coverage: "unverified" } };
  const closed = traversal.covered && traversal.returned;
  const publishable = closed ? attempts : attempts.slice(0, 1);
  const edges = publishable.flatMap(({ reason, depth, observation, attestation }) => reason === null && observation.callee && attestation
    ? [{ file: request.file, caller: observation.callee.caller, callSite: observation.callee.token,
      expression: observation.callee.expression, target: attestation.target, depth }]
    : []);
  const status = closed ? "achieved" : edges.length ? "partial" : "incomplete";
  return { ...common, status, edges, reasonCode: traversal.reason,
    trace: { ...trace, stoppedAt: closed ? "depth" : "terminal", coverage: closed ? "anchor_two_hop_closed" : status } };
}
