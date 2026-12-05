import { randomUUID } from "node:crypto";
import { type Candidate, type EvidenceProjection, type FeatureThresholds, type SkillDescriptor, type StepContext } from "../../training/unified-encoder.js";
import { CPP_LOCAL_SINK_BLOCK_ORDER_REPLAY_VERSION, CPP_LOCAL_SINK_COMPETITION_REPLAY_VERSION, CPP_LOCAL_SINK_DIAGNOSTIC_VERSION,
  CPP_LOCAL_SINK_ENCODER_VERSION, CPP_LOCAL_SINK_FROZEN_VERSION,
  CPP_LOCAL_SINK_INVARIANT_DIAGNOSTIC_VERSION, CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION,
  CPP_LOCAL_SINK_INVARIANT_FROZEN_VERSION, CPP_LOCAL_SINK_INVARIANT_TRAINED_VERSION,
  CPP_LOCAL_SINK_MODEL_ID, CPP_LOCAL_SINK_ORDER_BALANCED_VERSION, CPP_LOCAL_SINK_ORDER_DIAGNOSTIC_VERSION, CPP_LOCAL_SINK_ORDER_ENCODER_VERSION,
  CPP_LOCAL_SINK_ORDER_FROZEN_VERSION, CPP_LOCAL_SINK_ORDER_TRAINED_VERSION, CPP_LOCAL_SINK_SCOPE_REPLAY_VERSION,
  CPP_LOCAL_SINK_TRAINED_VERSION } from "../../training/unified-model-package.js";
import { encodeCppDirectCallGroup } from "./cpp-direct-call-model.js";
import { observeCppLocalSink } from "./cpp-local-sink-observation.js";
import { loadCppQueryPackage } from "./cpp-query-package.js";
import { readCppSource } from "./cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Request = { repo: string; file: string; position: { line: number; column: number }; direction: "sink"; maxDepth: 1 };
type Stage = "observe" | "read" | "terminal";
type Observation = Omit<ReturnType<typeof observeCppLocalSink>, "verify">;
type Read = Observation["candidates"][number];
type Attestation = { read: Read; receipt: string; reason: string | null };

const schema = "nnanything.nn-code.cpp-local-sink.v1";
const route = { domain: "cpp", decisionKind: "R" } as const;
const skills = ([
  ["observe", "observe", "retained_clang_ast", "read_only"],
  ["read", "verify", "same_source_consumer_attestation", "read_only"],
  ["terminal", "return_control", "first_local_consumer_attestation", "control"],
] as const).map(([stage, semanticClass, executorRef, effect]): SkillDescriptor => ({
  skillRef: `cpp.local-sink.${stage}`, skillKey: `cpp.local-sink.${stage}`, contractVersion: "1",
  semanticClass, executorRef, effects: [effect], capabilities: [], ordering: "ordered",
  parameterSchema: { schemaVersion: "1", parameters: [] },
}));

export function rejectCppLocalSink(request: Request, reasonCode: string, stoppedAt = "request") {
  return { schema, request, status: "rejected" as const, reasonCode, edges: [], modelSelections: [],
    trace: { stoppedAt, reads: [], coverage: "unobserved" } };
}

export function encodeCppLocalSinkGroup(context: StepContext, thresholds: FeatureThresholds,
  observed: Observation | null, sourceBytes: number) {
  return encodeCppDirectCallGroup(context, thresholds, null).map(row => {
    if (!observed) return row;
    const invariant = thresholds.encoderVersion === CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION;
    const vector = [...row.vector];
    const write = observed.write;
    const read = observed.candidates.find(candidate => candidate.ref === row.candidateRef);
    const withinWriteBlock = write && read ? write.blocks.every((block, index) => block === read.blocks[index]) : undefined;
    const fields = [
      [23, "G2", "writeObserved", Number(write !== null)],
      [44, "G5", "readProposal", Number(read !== undefined)],
      [45, "G5", "sameSpelling", read ? 1 : undefined],
      [46, "G5", "assignmentRhs", invariant ? 0 : read ? Number(read.assignmentRhs) : undefined],
      [47, "G5", "readAfterWrite", write && read ? Number(write.expression.endByte <= read.token.startByte) : undefined],
      [51, "G6", "readPosition", read ? read.token.startByte / sourceBytes : undefined],
      [31, "G3", "insideWriteBlock", invariant ? 0 : withinWriteBlock === undefined ? undefined : Number(withinWriteBlock)],
      [60, "G7", "separateBlockDeclaration", read ? Number(read.sameNameDeclarationOutsideWriteBlocks) : undefined],
      [61, "G7", "sameBlock", invariant ? 0 : write && read ? Number(withinWriteBlock && write.blocks.length === read.blocks.length) : undefined],
    ] as const;
    const missingMode = row.missingMode.filter(item => !fields.some(([slotIndex]) => slotIndex === item.slotIndex));
    for (const [slotIndex, block, field, value] of fields) {
      vector[slotIndex] = value ?? -1;
      if (value === undefined) missingMode.push({ slotIndex, block, fieldRef: `cpp.value.sink.${field}`, fill: -1, reason: "not_requested" });
    }
    if (invariant || thresholds.encoderVersion === CPP_LOCAL_SINK_ORDER_ENCODER_VERSION) {
      if (write && read && write.expression.endByte <= read.token.startByte) {
        const earlier = observed.candidates.filter(candidate =>
          write.expression.endByte <= candidate.token.startByte && candidate.token.startByte < read.token.startByte);
        vector[55] = Math.min(3, earlier.length) / 3;
      } else {
        vector[55] = -1;
        missingMode.push({ slotIndex: 55, block: "G6", fieldRef: "cpp.value.sink.priorReadOrder",
          reason: "not_requested", fill: -1 });
      }
    }
    return { ...row, vector, missingMode };
  });
}

export async function runCppLocalSink(request: Request, packagePath: string) {
  const { model, thresholds, tensors } = await loadCppQueryPackage(packagePath, CPP_LOCAL_SINK_MODEL_ID,
    CPP_LOCAL_SINK_ENCODER_VERSION, CPP_LOCAL_SINK_DIAGNOSTIC_VERSION, [CPP_LOCAL_SINK_FROZEN_VERSION, CPP_LOCAL_SINK_TRAINED_VERSION],
    [{ encoderVersion: CPP_LOCAL_SINK_ORDER_ENCODER_VERSION, diagnosticVersion: CPP_LOCAL_SINK_ORDER_DIAGNOSTIC_VERSION,
      candidateVersions: [CPP_LOCAL_SINK_ORDER_FROZEN_VERSION, CPP_LOCAL_SINK_ORDER_TRAINED_VERSION,
        CPP_LOCAL_SINK_ORDER_BALANCED_VERSION, CPP_LOCAL_SINK_SCOPE_REPLAY_VERSION, CPP_LOCAL_SINK_COMPETITION_REPLAY_VERSION,
        CPP_LOCAL_SINK_BLOCK_ORDER_REPLAY_VERSION] },
    { encoderVersion: CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION, diagnosticVersion: CPP_LOCAL_SINK_INVARIANT_DIAGNOSTIC_VERSION,
      candidateVersions: [CPP_LOCAL_SINK_INVARIANT_FROZEN_VERSION, CPP_LOCAL_SINK_INVARIANT_TRAINED_VERSION] }]);
  const requestRef = randomUUID();
  const goalRef = `${requestRef}:goal`;
  const selections: { stage: Stage; stepRef: string; previousStepRef: string | null; receipt: string | null; context: StepContext;
    vectors: ReturnType<typeof encodeCppLocalSinkGroup>; rawScores: { candidateRef: string; score: number }[];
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
      observedRevision: 2, resultRef: attestation.read.ref });
    const receipt = stage === "read" ? sourceReceipt : attestation?.receipt ?? null;
    const skillRef = `cpp.local-sink.${stage}`;
    const candidates: Candidate[] = options.map(option => ({
      candidateRef: option, goalRef, skillRef, optionSemantics: option.startsWith("read@") ? "advance" : option,
      candidateKind: option === "DEFER" || option === "RETURN" ? "control" : "action",
      targetRef: option.startsWith("read@") ? option : request.file, arguments: [], parameterProjection: [],
      bindingProjection: null, edgeRef: null, evidenceRefs: evidence.map(item => item.evidenceRef),
    }));
    const context: StepContext = {
      contextId: stepRef, requestRef, stepId: stepRef, route, inputSchema: "nnanything.unified-step.v1",
      goal: { goalRef, kind: "verify", targetRef: `${request.file}:${request.position.line}:${request.position.column}`,
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      state: { stateRef: stepRef, revision: evidence.length, facts: [], objectRefs: [request.file], evidence, conflicts: [] },
      action: { previousActionRef: previous?.selected ? `cpp.local-sink.${previous.selected === "DEFER" ? "DEFER" : previous.stage}` : null,
        receiptRef: receipt, outcome: attestation?.reason ? "failed" : receipt ? "success" : "none" },
      evaluation: { conditionStates: stage === "terminal" ? [{ conditionRef: "cpp.local-sink.read-attested",
        state: attestation?.reason === null ? "satisfied" : "unsatisfied", evidence }] : [], gaps: [] },
      skills, candidateGroup: { candidateGroupRef: stepRef, count: candidates.length, enumeration: "complete", candidates },
      executionPolicy: { remainingBudget: { state: "known", value: stage === "terminal" ? 0 : 1, evidenceRefs: [] },
        allowedEffects: ["read_only", "control"], authorizationRevision: 0 },
      missingProjections: [], bindingProjections: [], bindingEdges: [],
    };
    const vectors = encodeCppLocalSinkGroup(context, thresholds, observed, size);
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
    const { verify, ...observed } = observeCppLocalSink(source, request.position);
    const proposed = choose("read", [...observed.candidates.map(read => read.ref), "DEFER"], source.receipt, observed, source.bytes.length);
    const read = observed.candidates.find(item => item.ref === proposed.selected);
    const attestation = read && verify ? { read, receipt: `${proposed.stepRef}:attestation`, reason: observed.reason ?? verify(read) } : null;
    const stop = choose("terminal", ["RETURN", "DEFER"], source.receipt, null, 0, attestation);
    const reason = observed.reason ?? proposed.reason ?? attestation?.reason ?? stop.reason
      ?? (attestation && stop.selected === "RETURN" ? null : "CPP_MODEL_DEFERRED");
    steps.push({ observed, attestation, reason });
  });
  const step = steps[0];
  const trace = { reads: scanned.reads, compiler: scanned.compiler, observed: step?.observed ?? null,
    attestation: step?.attestation ?? null };
  if (scanned.status !== "observed" || !step?.attestation || !step.observed.write || step.reason) {
    return { ...common, status: "incomplete" as const,
      reasonCode: scanned.status === "observed" ? step?.reason ?? "CPP_VALUE_CONSUMER_UNOBSERVED" : scanned.reason,
      edges: [], trace: { ...trace, stoppedAt: scanned.status === "observed" ? "terminal" : scanned.stoppedAt, coverage: "anchor_unresolved" } };
  }
  return { ...common, status: "achieved" as const, reasonCode: null,
    edges: [{ file: request.file, origin: step.observed.write, read: step.attestation.read, receipt: step.attestation.receipt, depth: 1 }],
    trace: { ...trace, stoppedAt: "depth", coverage: "anchor_first_local_consumer" } };
}
