import { randomUUID } from "node:crypto";
import {
  encodeUnifiedCandidateGroup, type Candidate, type DeclarationRequest, type EncoderMissingMode, type EvidenceProjection,
  type FeatureThresholds, type SkillDescriptor, type StepContext,
} from "../../training/unified-encoder.js";
import {
  CPP_DECLARATION_DIAGNOSTIC_VERSION, CPP_DECLARATION_ENCODER_VERSION, CPP_DECLARATION_FROZEN_VERSION, CPP_DECLARATION_MODEL_ID,
  CPP_DECLARATION_REPLAY_VERSION, CPP_DECLARATION_TRAINED_VERSION,
} from "../../training/unified-model-package.js";
import { loadCppQueryPackage } from "./cpp-query-package.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";
import { readCppSource, type CppDeclarationInventory, type CppFunctionObservation } from "./cpp-retained-observation.js";

type Request = { repo: string; file: string; name: string };
type Option = "observe" | "judge=true" | "judge=false" | "judge=unknown" | "RETURN" | "DEFER";
type Stage = "observe" | "judge" | "terminal";

const schema = "nnanything.nn-code.cpp-declaration.v1";
const route = { domain: "cpp", decisionKind: "R" } as const;
const skills = ([
  { stage: "observe", semanticClass: "observe", executorRef: "retained_clang_ast", effects: ["read_only"] },
  { stage: "judge", semanticClass: "verify", executorRef: "same_source_declaration", effects: ["read_only"] },
  { stage: "terminal", semanticClass: "return_control", executorRef: "declaration_inventory", effects: ["control"] },
] as const).map((skill): SkillDescriptor => ({
  skillRef: `cpp.declaration.${skill.stage}`, skillKey: `cpp.declaration.${skill.stage}`, contractVersion: "1",
  semanticClass: skill.semanticClass,
  parameterSchema: { schemaVersion: "1", parameters: [] }, capabilities: [], effects: skill.effects,
  executorRef: skill.executorRef, ordering: "ordered",
}));

export async function loadCppDeclarationPackage(path: string) {
  return loadCppQueryPackage(path, CPP_DECLARATION_MODEL_ID, CPP_DECLARATION_ENCODER_VERSION, CPP_DECLARATION_DIAGNOSTIC_VERSION,
    [CPP_DECLARATION_FROZEN_VERSION, CPP_DECLARATION_TRAINED_VERSION, CPP_DECLARATION_REPLAY_VERSION]);
}

export function encodeCppDeclarationGroup(context: StepContext<DeclarationRequest>, thresholds: FeatureThresholds,
  candidate: CppFunctionObservation | null, coverage: boolean | null) {
  const slots: Array<Pick<EncoderMissingMode, "slotIndex" | "block" | "fieldRef"> & { value: number | undefined }> = [
    { slotIndex: 23, block: "G2", fieldRef: "cpp.explicitBody", value: candidate?.hasBody == null ? undefined : Number(candidate.hasBody) },
    { slotIndex: 31, block: "G3", fieldRef: "cpp.syntaxCoverage", value: coverage === null ? undefined : Number(coverage) },
    { slotIndex: 44, block: "G5", fieldRef: "x[44].visibleBinding", value: candidate ? 1 : undefined },
    { slotIndex: 45, block: "G5", fieldRef: "x[45].matchingName", value: candidate ? Number(candidate.name === context.goal.requestedDeclaration?.name) : undefined },
    { slotIndex: 46, block: "G5", fieldRef: "x[46].matchingKind", value: candidate ? 1 : undefined },
    { slotIndex: 61, block: "G7", fieldRef: "x[61].matchingModule", value: candidate ? Number(candidate.owner.length === 0) : undefined },
    { slotIndex: 62, block: "G7", fieldRef: "x[62].matchingDeclaration", value: undefined },
  ];
  return encodeUnifiedCandidateGroup(context, thresholds).map(row => {
    const vector = [...row.vector];
    const missingMode = [...row.missingMode];
    for (const { value, ...slot } of slots) {
      vector[slot.slotIndex] = value ?? -1;
      if (value === undefined) missingMode.push({ ...slot, reason: "not_requested", fill: -1 });
    }
    if (candidate) {
      vector[47] = 0;
      vector[60] = 1;
      vector[63] = 0;
    }
    return { ...row, vector, missingMode };
  });
}

export function rejectCppDeclaration(request: Request, reasonCode: string, stoppedAt: string) {
  return { schema, request, status: "rejected" as const, reasonCode, outcome: "insufficient_evidence", symbols: [], modelSelections: [],
    trace: { stoppedAt, reads: [] } };
}

export async function runCppDeclaration(request: Request, packagePath: string) {
  const { model, thresholds, tensors } = await loadCppDeclarationPackage(packagePath);
  const requestRef = randomUUID();
  const goalRef = `${requestRef}:goal`;
  const modelSelections: { stage: Stage; stepRef: string; candidate: CppFunctionObservation | null;
    context: StepContext<DeclarationRequest>; rawScores: { candidateRef: string; score: number }[];
    vectors: ReturnType<typeof encodeUnifiedCandidateGroup>; selected: Option | null; reason: string | null }[] = [];
  let observation: { inventory: CppDeclarationInventory; receipt: string } | null = null;

  function choose(stage: Stage, options: readonly Option[], candidate: CppFunctionObservation | null = null, determinate = false) {
    const stepRef = `${requestRef}:step:${modelSelections.length}`;
    const receipt = observation?.receipt ?? null;
    const evidence: EvidenceProjection[] = receipt ? [{ evidenceRef: receipt, typeStep: "syntax", scopeRef: request.file,
      observedRevision: 1, resultRef: candidate?.ref ?? null }] : [];
    const candidates: Candidate[] = options.map(option => ({
      candidateRef: option, goalRef, skillRef: `cpp.declaration.${stage}`, optionSemantics: option,
      candidateKind: stage === "judge" ? "relation" : option === "observe" ? "action" : "control",
      targetRef: candidate?.ref ?? request.file, arguments: [], bindingProjection: null, edgeRef: null,
      parameterProjection: [], evidenceRefs: receipt ? [receipt] : [],
    }));
    const context: StepContext<DeclarationRequest> = { contextId: stepRef, requestRef, stepId: stepRef, route,
      inputSchema: "nnanything.unified-step.v1", goal: { goalRef, kind: "verify", targetRef: `${request.file}:${request.name}`,
        requestedDeclaration: { declarationRef: null, moduleRef: request.file, name: request.name, kind: "function", role: "local", evidenceRefs: [] },
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      state: { stateRef: stepRef, revision: receipt ? 1 : 0, facts: [], objectRefs: [request.file], evidence, conflicts: [] },
      action: { previousActionRef: receipt ? "cpp.declaration.observe" : null, receiptRef: receipt, outcome: receipt ? "success" : "none" },
      evaluation: { conditionStates: stage === "terminal" ? [{ conditionRef: "cpp.declaration.judgments-determinate",
        state: determinate ? "satisfied" : "unsatisfied", evidence }] : [], gaps: [] },
      skills, candidateGroup: { candidateGroupRef: stepRef, count: candidates.length, enumeration: "complete", candidates },
      executionPolicy: { remainingBudget: { state: "known", value: receipt ? 0 : 1, evidenceRefs: [] },
        allowedEffects: ["read_only", "control"], authorizationRevision: 0 }, missingProjections: [], bindingProjections: [], bindingEdges: [] };
    const vectors = encodeCppDeclarationGroup(context, thresholds, candidate, observation?.inventory.closed ?? null);
    const decision = scoreTsJsSymbolGroup(vectors, tensors);
    const selected = options.find(option => option === decision.selected?.candidateRef) ?? null;
    modelSelections.push({ stage, stepRef, context, candidate, vectors, rawScores: decision.scores, selected, reason: decision.reason });
    return decision.reason ? { selected, reason: decision.reason } : { selected, reason: null };
  }

  const opened = choose("observe", ["observe", "DEFER"]);
  const common = { schema, request, model, modelSelections };
  if (opened.selected !== "observe") {
    return { ...common, status: "incomplete" as const, outcome: "insufficient_evidence", symbols: [],
      reasonCode: opened.reason ?? "CPP_MODEL_DEFERRED", trace: { stoppedAt: "source_select", reads: [] } };
  }
  const outcomes: { candidate: CppFunctionObservation; selected: Option | null }[] = [];
  let terminal: ReturnType<typeof choose> | null = null;
  const scanned = await readCppSource(request.repo, request.file, "declaration", ({ inventory, receipt }) => {
    observation = { inventory, receipt };
    for (const candidate of inventory.candidates) {
      const decision = choose("judge", ["judge=true", "judge=false", "judge=unknown"], candidate);
      outcomes.push({ candidate, selected: decision.selected });
    }
    terminal = choose("terminal", ["RETURN", "DEFER"], null,
      outcomes.every(({ selected }) => selected === "judge=true" || selected === "judge=false"));
  });
  if (scanned.status !== "observed") {
    const reads = scanned.reads.filter(read => "bytesRead" in read);
    const readFailures = scanned.reads.filter(read => "error" in read);
    return { ...common, status: "incomplete" as const, outcome: "insufficient_evidence", symbols: [], reasonCode: scanned.reason,
      trace: { stoppedAt: scanned.stoppedAt, reads, compiler: scanned.compiler, ...(readFailures.length ? { readFailures } : {}) } };
  }
  const judged = outcomes.map(({ candidate, selected }) => {
    const expected = candidate.hasBody === true && candidate.owner.length === 0 && candidate.name === request.name;
    return { candidate, selected, accepted: selected === (expected ? "judge=true" : "judge=false") };
  });
  const stop = terminal as ReturnType<typeof choose> | null;
  const reason = stop?.reason ?? scanned.inventory.boundaries[0] ?? (stop?.selected !== "RETURN" ? "CPP_MODEL_DEFERRED"
    : judged.some(item => !item.accepted) ? "CPP_DECLARATION_PROPOSAL_UNVERIFIED" : null);
  const trace = { stoppedAt: reason === null ? "complete" : "terminal", reads: scanned.reads,
    compiler: scanned.compiler, coverageClosed: scanned.inventory.closed, boundaries: scanned.inventory.boundaries, judgments: judged };
  if (reason !== null) return { ...common, status: "incomplete" as const, outcome: "insufficient_evidence", reasonCode: reason, symbols: [], trace };
  const symbols = judged.filter(item => item.selected === "judge=true").map(item => item.candidate);
  return { ...common, status: "achieved" as const, outcome: symbols.length ? "witnessed_match" : "scope_exhausted_no_match", symbols, trace };
}
