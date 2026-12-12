import { randomUUID } from "node:crypto";
import {
  encodeUnifiedCandidateGroup, type Candidate, type EvidenceProjection, type FeatureThresholds, type SkillDescriptor, type StepContext,
} from "../../training/unified-encoder.js";
import {
  CPP_DIRECT_CALL_DIAGNOSTIC_VERSION, CPP_DIRECT_CALL_ENCODER_VERSION, CPP_DIRECT_CALL_FROZEN_VERSION, CPP_DIRECT_CALL_MODEL_ID,
  CPP_DIRECT_CALL_TRAINED_VERSION,
} from "../../training/unified-model-package.js";
import { observeCppDirectCall } from "./cpp-direct-call-observation.js";
import { loadCppQueryPackage } from "./cpp-query-package.js";
import { readCppSource, type CppFunctionObservation } from "./cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Request = { repo: string; file: string; position: { line: number; column: number }; maxDepth: 1 };
type Stage = "observe" | "select" | "terminal";
type Observation = ReturnType<typeof observeCppDirectCall>;
type Projection = Pick<Observation, "callee" | "candidates">;
type Proposal = { target: CppFunctionObservation; reason: string | null; receipt: string };

const schema = "nnanything.nn-code.cpp-direct-call.v1";
const route = { domain: "cpp", decisionKind: "R" } as const;
const skills = ([
  ["observe", "observe", "retained_clang_ast", "read_only"],
  ["select", "verify", "same_source_direct_call", "read_only"],
  ["terminal", "return_control", "direct_call_attestation", "control"],
] as const).map(([stage, semanticClass, executorRef, effect]): SkillDescriptor => ({
  skillRef: `cpp.direct-call.${stage}`, skillKey: `cpp.direct-call.${stage}`, contractVersion: "1",
  semanticClass, executorRef, effects: [effect], capabilities: [], ordering: "ordered",
  parameterSchema: { schemaVersion: "1", parameters: [] },
}));

export function rejectCppDirectCall(request: Request, reasonCode: string, stoppedAt = "request") {
  return { schema, request, status: "rejected" as const, reasonCode, edges: [], modelSelections: [],
    trace: { stoppedAt, reads: [], coverage: "unobserved" } };
}

export function encodeCppDirectCallGroup(context: StepContext, thresholds: FeatureThresholds, observation: Projection | null) {
  return encodeUnifiedCandidateGroup(context, thresholds).map(row => {
    const vector = [...row.vector];
    const missingMode = [...row.missingMode];
    const callee = observation?.callee;
    const target = observation?.candidates.find(item => item.ref === row.candidateRef);
    const fields = [
      [23, "G2", "cpp.call.bareCalleeObserved", observation ? Number(callee !== null) : undefined],
      [31, "G3", "cpp.call.lexicalShadow", callee ? Number(callee.locallyShadowed) : undefined],
      [44, "G5", "cpp.call.definitionCandidate", observation ? Number(target !== undefined) : undefined],
      [45, "G5", "cpp.call.sameName", callee && target ? Number(target.name === callee.name) : undefined],
      [46, "G5", "cpp.call.sameNameDefinitions", callee ? Math.min(2, callee.sameNameDefinitions) : undefined],
      [47, "G5", "cpp.call.sameNamePrototypes", callee ? Math.min(2, callee.sameNamePrototypes) : undefined],
      [61, "G7", "cpp.call.definitionBeforeCaller", callee && target
        ? Number(target.declarationSpan.startByte < callee.caller.declarationSpan.startByte) : undefined],
      [62, "G7", "x[62].matchingDeclaration", undefined],
    ] as const;
    for (const [slotIndex, block, fieldRef, value] of fields) {
      vector[slotIndex] = value ?? -1;
      if (value === undefined) missingMode.push({ slotIndex, block, fieldRef, reason: "not_requested", fill: -1 });
    }
    return { ...row, vector, missingMode };
  });
}

export async function runCppDirectCall(request: Request, packagePath: string) {
  const { model, thresholds, tensors } = await loadCppQueryPackage(packagePath, CPP_DIRECT_CALL_MODEL_ID, CPP_DIRECT_CALL_ENCODER_VERSION,
    CPP_DIRECT_CALL_DIAGNOSTIC_VERSION, [CPP_DIRECT_CALL_FROZEN_VERSION, CPP_DIRECT_CALL_TRAINED_VERSION]);
  const requestRef = randomUUID();
  const goalRef = `${requestRef}:goal`;
  const modelSelections: { stage: Stage; stepRef: string; previousStepRef: string | null; receipt: string | null;
    context: StepContext; vectors: ReturnType<typeof encodeUnifiedCandidateGroup>; rawScores: { candidateRef: string; score: number }[];
    selected: string | null; reason: string | null }[] = [];
  const common = { schema, request, model, modelSelections };

  function choose(stage: Stage, options: readonly string[], readReceipt: string | null,
    observation: Observation | null = null, proposal: Proposal | null = null) {
    const stepRef = `${requestRef}:step:${modelSelections.length}`;
    const skillRef = `cpp.direct-call.${stage}`;
    const receipt = proposal?.receipt ?? readReceipt;
    const evidence: EvidenceProjection[] = readReceipt ? [{
      evidenceRef: readReceipt, typeStep: "syntax", scopeRef: request.file, observedRevision: 1, resultRef: null,
    }] : [];
    if (proposal) evidence.push({ evidenceRef: proposal.receipt, typeStep: "receipt", scopeRef: request.file,
      observedRevision: 2, resultRef: proposal.target.ref });
    const candidates: Candidate[] = options.map(option => ({
      candidateRef: option, goalRef, skillRef, optionSemantics: option.startsWith("decl@") ? "advance" : option,
      candidateKind: option.startsWith("decl@") || option === "observe" ? "action" : "control",
      targetRef: option.startsWith("decl@") ? option : request.file, arguments: [], bindingProjection: null,
      edgeRef: null, parameterProjection: [], evidenceRefs: evidence.map(item => item.evidenceRef),
    }));
    const context: StepContext = {
      contextId: stepRef, requestRef, stepId: stepRef, route, inputSchema: "nnanything.unified-step.v1",
      goal: { goalRef, kind: "verify", targetRef: `${request.file}:${request.position.line}:${request.position.column}`,
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      state: { stateRef: stepRef, revision: proposal ? 2 : readReceipt ? 1 : 0, facts: [], objectRefs: [request.file], evidence, conflicts: [] },
      action: { previousActionRef: readReceipt ? `cpp.direct-call.${proposal ? "select" : "observe"}` : null,
        receiptRef: receipt, outcome: proposal?.reason ? "failed" : receipt ? "success" : "none" },
      evaluation: { conditionStates: stage === "terminal" ? [{ conditionRef: "cpp.direct-call.proposal-attested",
        state: proposal?.reason === null ? "satisfied" : "unsatisfied", evidence }] : [], gaps: [] },
      skills, candidateGroup: { candidateGroupRef: stepRef, count: candidates.length, enumeration: "complete", candidates },
      executionPolicy: { remainingBudget: { state: "known", value: receipt ? 0 : 1, evidenceRefs: [] },
        allowedEffects: ["read_only", "control"], authorizationRevision: 0 },
      missingProjections: [], bindingProjections: [], bindingEdges: [],
    };
    const vectors = encodeCppDirectCallGroup(context, thresholds, observation);
    const decision = scoreTsJsSymbolGroup(vectors, tensors);
    const selection = { stage, stepRef, previousStepRef: modelSelections.at(-1)?.stepRef ?? null,
      receipt, context, vectors, rawScores: decision.scores, selected: decision.selected?.candidateRef ?? null, reason: decision.reason };
    modelSelections.push(selection);
    return selection;
  }

  const opened = choose("observe", ["observe", "DEFER"], null);
  if (opened.selected !== "observe") {
    return { ...common, status: "incomplete" as const, reasonCode: opened.reason ?? "CPP_MODEL_DEFERRED", edges: [],
      trace: { stoppedAt: "source_select", reads: [], coverage: "unobserved" } };
  }
  const steps: { observation: Observation; proposal: Proposal | null; reason: string | null }[] = [];
  const scanned = await readCppSource(request.repo, request.file, "direct-call", source => {
    const observation = observeCppDirectCall(source, request.position);
    const selected = choose("select", [...observation.candidates.map(candidate => candidate.ref), "DEFER"], source.receipt, observation);
    const target = observation.candidates.find(candidate => candidate.ref === selected.selected);
    const proposal = target ? { target, reason: observation.verify ? observation.verify(target) : observation.reason,
      receipt: `${selected.stepRef}:attestation` } : null;
    const stopped = choose("terminal", ["RETURN", "DEFER"], source.receipt, observation, proposal);
    steps.push({ observation, proposal, reason: observation.reason ?? selected.reason ?? proposal?.reason ?? stopped.reason
      ?? (proposal && stopped.selected === "RETURN" ? null : "CPP_MODEL_DEFERRED") });
  });
  const step = steps[0];
  const reads = scanned.reads;
  const observed = step ? { callee: step.observation.callee, candidates: step.observation.candidates, proposal: step.proposal } : null;
  if (scanned.status !== "observed" || step?.reason || !step?.observation.callee || !step.proposal) {
    const refreshed = scanned.status === "observed";
    return { ...common, status: "incomplete" as const, reasonCode: refreshed ? step?.reason ?? "CPP_CALL_TARGET_UNVERIFIED" : scanned.reason,
      edges: [], trace: { stoppedAt: refreshed ? "terminal" : scanned.stoppedAt, reads, compiler: scanned.compiler, observed,
        coverage: "anchor_unresolved" } };
  }
  const { caller, token, expression } = step.observation.callee;
  return { ...common, status: "achieved" as const,
    edges: [{ file: request.file, caller, callSite: token, expression, target: step.proposal.target, depth: 1 }],
    trace: { stoppedAt: "depth", reads, compiler: scanned.compiler, observed, coverage: "anchor_one_hop" } };
}
