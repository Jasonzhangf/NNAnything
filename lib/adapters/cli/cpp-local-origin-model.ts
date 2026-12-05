import { randomUUID } from "node:crypto";
import { type Candidate, type EvidenceProjection, type FeatureThresholds, type SkillDescriptor, type StepContext } from "../../training/unified-encoder.js";
import { CPP_LOCAL_ORIGIN_DIAGNOSTIC_VERSION, CPP_LOCAL_ORIGIN_ENCODER_VERSION, CPP_LOCAL_ORIGIN_FROZEN_VERSION,
  CPP_LOCAL_ORIGIN_MODEL_ID, CPP_LOCAL_ORIGIN_ORDER_DIAGNOSTIC_VERSION, CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION,
  CPP_LOCAL_ORIGIN_ORDER_FROZEN_VERSION, CPP_LOCAL_ORIGIN_ORDER_TRAINED_VERSION,
  CPP_LOCAL_ORIGIN_SCOPE_REPLAY_VERSION, CPP_LOCAL_ORIGIN_TEMPORAL_REPLAY_VERSION,
  CPP_LOCAL_ORIGIN_TRAINED_VERSION } from "../../training/unified-model-package.js";
import { encodeCppDirectCallGroup } from "./cpp-direct-call-model.js";
import { observeCppLocalOrigin } from "./cpp-local-origin-observation.js";
import { loadCppQueryPackage } from "./cpp-query-package.js";
import { readCppSource } from "./cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Request = { repo: string; file: string; position: { line: number; column: number }; direction: "origin"; maxDepth: 1 };
type Stage = "observe" | "write" | "terminal";
type Observation = Omit<ReturnType<typeof observeCppLocalOrigin>, "verify">;
type Write = Observation["candidates"][number];
type Attestation = { write: Write; receipt: string; reason: string | null };

const schema = "nnanything.nn-code.cpp-local-origin.v1";
const route = { domain: "cpp", decisionKind: "R" } as const;
const skills = ([
  ["observe", "observe", "retained_clang_ast", "read_only"],
  ["write", "verify", "same_source_write_attestation", "read_only"],
  ["terminal", "return_control", "local_value_attestation", "control"],
] as const).map(([stage, semanticClass, executorRef, effect]): SkillDescriptor => ({
  skillRef: `cpp.local-origin.${stage}`, skillKey: `cpp.local-origin.${stage}`, contractVersion: "1",
  semanticClass, executorRef, effects: [effect], capabilities: [], ordering: "ordered",
  parameterSchema: { schemaVersion: "1", parameters: [] },
}));

export function rejectCppLocalOrigin(request: Request, reasonCode: string, stoppedAt = "request") {
  return { schema, request, status: "rejected" as const, reasonCode, edges: [], modelSelections: [],
    trace: { stoppedAt, reads: [], coverage: "unobserved" } };
}

export function encodeCppLocalOriginGroup(context: StepContext, thresholds: FeatureThresholds,
  observed: Observation | null, sourceBytes: number) {
  return encodeCppDirectCallGroup(context, thresholds, null).map(row => {
    if (!observed) return row;
    const vector = [...row.vector];
    let missingMode = row.missingMode.filter(item => item.slotIndex !== 23 && item.slotIndex !== 44);
    const read = observed.read;
    const write = observed.candidates.find(candidate => candidate.ref === row.candidateRef);
    vector[23] = Number(read !== null);
    vector[44] = Number(write !== undefined);
    vector[60] = write ? Number(write.sameNameDeclarationOutsideReadBlocks) : -1;
    if (!write) missingMode.push({ slotIndex: 60, block: "G7", fieldRef: "cpp.value.origin.separateBlockDeclaration",
      reason: "not_requested", fill: -1 });
    if (thresholds.encoderVersion === CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION) {
      if (write && read && write.expression.endByte <= read.token.startByte) {
        const intervening = observed.candidates.filter(candidate =>
          write.expression.endByte < candidate.expression.endByte && candidate.expression.endByte <= read.token.startByte);
        vector[55] = Math.min(3, intervening.length) / 3;
      } else {
        vector[55] = -1;
        missingMode.push({ slotIndex: 55, block: "G6", fieldRef: "cpp.value.origin.interveningWriteOrder",
          reason: "not_requested", fill: -1 });
      }
    }
    if (read && write) {
      vector[31] = Number(write.blockPath.every((block, index) => block === read.blockPath[index]));
      vector[45] = 1;
      vector[46] = Number(write.role === "assignment");
      vector[47] = Number(write.expression.endByte <= read.token.startByte);
      vector[51] = write.expression.endByte / sourceBytes;
      vector[61] = Number(vector[31] === 1 && write.blockPath.length === read.blockPath.length);
      missingMode = missingMode.filter(item => ![31, 45, 46, 47, 61].includes(item.slotIndex));
    } else {
      vector[51] = -1;
      missingMode.push({ slotIndex: 51, block: "G6", fieldRef: "cpp.value.origin.writeCommitPosition",
        reason: "not_requested", fill: -1 });
    }
    return { ...row, vector, missingMode };
  });
}

export async function runCppLocalOrigin(request: Request, packagePath: string) {
  const { model, thresholds, tensors } = await loadCppQueryPackage(packagePath, CPP_LOCAL_ORIGIN_MODEL_ID,
    CPP_LOCAL_ORIGIN_ENCODER_VERSION, CPP_LOCAL_ORIGIN_DIAGNOSTIC_VERSION,
    [CPP_LOCAL_ORIGIN_FROZEN_VERSION, CPP_LOCAL_ORIGIN_TRAINED_VERSION, CPP_LOCAL_ORIGIN_SCOPE_REPLAY_VERSION,
      CPP_LOCAL_ORIGIN_TEMPORAL_REPLAY_VERSION], [{ encoderVersion: CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION,
      diagnosticVersion: CPP_LOCAL_ORIGIN_ORDER_DIAGNOSTIC_VERSION,
      candidateVersions: [CPP_LOCAL_ORIGIN_ORDER_FROZEN_VERSION, CPP_LOCAL_ORIGIN_ORDER_TRAINED_VERSION] }]);
  const requestRef = randomUUID();
  const goalRef = `${requestRef}:goal`;
  const selections: { stage: Stage; stepRef: string; previousStepRef: string | null; receipt: string | null; context: StepContext;
    vectors: ReturnType<typeof encodeCppLocalOriginGroup>; rawScores: { candidateRef: string; score: number }[];
    selected: string | null; reason: string | null }[] = [];
  const common = { schema, request, model, modelSelections: selections };
  const steps: { observed: Observation; attestation: Attestation | null; reason: string | null }[] = [];

  function choose(stage: Stage, options: readonly string[], sourceReceipt: string | null,
    observed: Observation | null = null, size = 0, attestation: Attestation | null = null) {
    const stepRef = `${requestRef}:step:${selections.length}`;
    const previous = selections.at(-1);
    const evidence: EvidenceProjection[] = sourceReceipt ? [{
      evidenceRef: sourceReceipt, typeStep: "syntax", scopeRef: request.file, observedRevision: 1, resultRef: null,
    }] : [];
    if (attestation) evidence.push({ evidenceRef: attestation.receipt, typeStep: "receipt", scopeRef: request.file,
      observedRevision: 2, resultRef: attestation.write.ref });
    const receipt = stage === "write" ? sourceReceipt : attestation?.receipt ?? null;
    const skillRef = `cpp.local-origin.${stage}`;
    const candidates: Candidate[] = options.map(option => ({
      candidateRef: option, goalRef, skillRef, optionSemantics: option.startsWith("write@") ? "advance" : option,
      candidateKind: option === "DEFER" || option === "RETURN" ? "control" : "action",
      targetRef: option.startsWith("write@") ? option : request.file, arguments: [], parameterProjection: [],
      bindingProjection: null, edgeRef: null, evidenceRefs: evidence.map(item => item.evidenceRef),
    }));
    const context: StepContext = {
      contextId: stepRef, requestRef, stepId: stepRef, route, inputSchema: "nnanything.unified-step.v1",
      goal: { goalRef, kind: "verify", targetRef: `${request.file}:${request.position.line}:${request.position.column}`,
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      state: { stateRef: stepRef, revision: evidence.length, facts: [], objectRefs: [request.file], evidence, conflicts: [] },
      action: { previousActionRef: previous?.selected ? `cpp.local-origin.${previous.selected === "DEFER" ? "DEFER" : previous.stage}` : null,
        receiptRef: receipt, outcome: attestation?.reason ? "failed" : receipt ? "success" : "none" },
      evaluation: { conditionStates: stage === "terminal" ? [{ conditionRef: "cpp.local-origin.write-attested",
        state: attestation?.reason === null ? "satisfied" : "unsatisfied", evidence }] : [], gaps: [] },
      skills, candidateGroup: { candidateGroupRef: stepRef, count: candidates.length, enumeration: "complete", candidates },
      executionPolicy: { remainingBudget: { state: "known", value: stage === "terminal" ? 0 : 1, evidenceRefs: [] },
        allowedEffects: ["read_only", "control"], authorizationRevision: 0 },
      missingProjections: [], bindingProjections: [], bindingEdges: [],
    };
    const vectors = encodeCppLocalOriginGroup(context, thresholds, observed, size);
    const decision = scoreTsJsSymbolGroup(vectors, tensors);
    const selection = { stage, stepRef, previousStepRef: previous?.stepRef ?? null, receipt, context,
      vectors, rawScores: decision.scores, selected: decision.selected?.candidateRef ?? null, reason: decision.reason };
    selections.push(selection);
    return selection;
  }

  const opened = choose("observe", ["observe", "DEFER"], null);
  if (opened.selected !== "observe") return { ...common, status: "incomplete" as const,
    reasonCode: opened.reason ?? "CPP_MODEL_DEFERRED", edges: [], trace: { stoppedAt: "source_select", reads: [], coverage: "unobserved" } };
  const scanned = await readCppSource(request.repo, request.file, "direct-call", source => {
    const { verify, ...observed } = observeCppLocalOrigin(source, request.position);
    const proposed = choose("write", [...observed.candidates.map(write => write.ref), "DEFER"], source.receipt, observed, source.bytes.length);
    const write = observed.candidates.find(item => item.ref === proposed.selected);
    const attestation = write && verify ? { write, receipt: `${proposed.stepRef}:attestation`,
      reason: observed.reason ?? verify(write) } : null;
    const terminal = choose("terminal", ["RETURN", "DEFER"], source.receipt, null, 0, attestation);
    const reason = observed.reason ?? proposed.reason ?? attestation?.reason ?? terminal.reason
      ?? (attestation && terminal.selected === "RETURN" ? null : "CPP_MODEL_DEFERRED");
    steps.push({ observed, attestation, reason });
  });
  const step = steps[0];
  const trace = { reads: scanned.reads, compiler: scanned.compiler, observed: step?.observed ?? null,
    attestation: step?.attestation ?? null };
  if (scanned.status !== "observed" || !step?.attestation || !step.observed.read || step.reason) {
    return { ...common, status: "incomplete" as const,
      reasonCode: scanned.status === "observed" ? step?.reason ?? "CPP_VALUE_SOURCE_UNOBSERVED" : scanned.reason,
      edges: [], trace: { ...trace, stoppedAt: scanned.status === "observed" ? "terminal" : scanned.stoppedAt, coverage: "anchor_unresolved" } };
  }
  return { ...common, status: "achieved" as const, reasonCode: null,
    edges: [{ file: request.file, origin: step.attestation.write, read: step.observed.read, receipt: step.attestation.receipt, depth: 1 }],
    trace: { ...trace, stoppedAt: "depth", coverage: "anchor_local_origin" } };
}
