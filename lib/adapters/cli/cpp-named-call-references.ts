import { randomUUID } from "node:crypto";
import { type Candidate, type EvidenceProjection, type SkillDescriptor, type StepContext } from "../../training/unified-encoder.js";
import { CPP_NAMED_CALL_REFS_DIAGNOSTIC_VERSION, CPP_NAMED_CALL_REFS_ENCODER_VERSION, CPP_NAMED_CALL_REFS_FROZEN_VERSION,
  CPP_NAMED_CALL_REFS_MODEL_ID, CPP_NAMED_CALL_REFS_TRAINED_VERSION } from "../../training/unified-model-package.js";
import { encodeCppDirectCallGroup } from "./cpp-direct-call-model.js";
import { cppReferenceDeclaratorBarriers, observeCppDirectCall, scanCppDirectCallBody } from "./cpp-direct-call-observation.js";
import { loadCppQueryPackage } from "./cpp-query-package.js";
import { readCppSource, type CppFunctionObservation, type CppSourceSpan } from "./cpp-retained-observation.js";
import { scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type Request = { repo: string; file: string; name: string };
type Stage = "observe" | "declaration" | "scan" | "relation" | "terminal";
type Projection = Pick<ReturnType<typeof observeCppDirectCall>, "callee" | "candidates">;
type Scan = ReturnType<typeof scanCppDirectCallBody> & { definition: CppFunctionObservation; receipt: string };
type Reference = { file: string; declaration: CppFunctionObservation; caller: CppFunctionObservation; callSite: CppSourceSpan };

const schema = "nnanything.nn-code.cpp-named-direct-references.v1";
const route = { domain: "cpp", decisionKind: "R" } as const;
const limits = { scans: 8, sites: 16 };
const skills = ([
  ["observe", "observe", "retained_clang_ast", "read_only"],
  ["declaration", "verify", "same_source_definition", "read_only"],
  ["scan", "observe", "retained_call_body_census", "read_only"],
  ["relation", "verify", "same_source_direct_call", "read_only"],
  ["terminal", "return_control", "reference_census_attestation", "control"],
] as const).map(([stage, semanticClass, executorRef, effect]): SkillDescriptor => ({
  skillRef: `cpp.references.${stage}`, skillKey: `cpp.references.${stage}`, contractVersion: "1",
  semanticClass, executorRef, effects: [effect], capabilities: [], ordering: "ordered",
  parameterSchema: { schemaVersion: "1", parameters: [] },
}));

export function rejectCppNamedCallReferences(request: Request, reasonCode: string, stoppedAt = "request") {
  return { schema, request, status: "rejected" as const, reasonCode, declaration: null, references: [], modelSelections: [],
    trace: { stoppedAt, reads: [], scans: [], attempts: [], coverageClosed: false } };
}

export async function runCppNamedCallReferences(request: Request, packagePath: string) {
  const { model, thresholds, tensors } = await loadCppQueryPackage(packagePath, CPP_NAMED_CALL_REFS_MODEL_ID,
    CPP_NAMED_CALL_REFS_ENCODER_VERSION, CPP_NAMED_CALL_REFS_DIAGNOSTIC_VERSION,
    [CPP_NAMED_CALL_REFS_FROZEN_VERSION, CPP_NAMED_CALL_REFS_TRAINED_VERSION]);
  const requestRef = randomUUID();
  const goalRef = `${requestRef}:goal`;
  const evidence: EvidenceProjection[] = [];
  const actions = new Map<string, { receipt: string; outcome: "success" | "failed" | "partial" }>();
  const declarators: { declarationRef: string; kind: string; location: CppSourceSpan | null }[] = [];
  const modelSelections: { stage: Stage; stepRef: string; previousStepRef: string | null; receipt: string | null;
    context: StepContext; vectors: ReturnType<typeof encodeCppDirectCallGroup>; rawScores: { candidateRef: string; score: number }[];
    selected: string | null; reason: string | null }[] = [];
  const common = { schema, request, model, modelSelections };
  const state: { declaration: CppFunctionObservation | null; declarationProposal: CppFunctionObservation | null;
    declarationReceipt: string | null; stop: string; reason: string | null; coverageClosed: boolean; returned: boolean;
    sourceBytes: number | null; unscanned: number; unscoredSites: number } = {
    declaration: null, declarationProposal: null, declarationReceipt: null, stop: "declaration", reason: null,
    coverageClosed: false, returned: false, sourceBytes: null, unscanned: 0, unscoredSites: 0,
  };
  const scans: Scan[] = [];
  const attempts: { scanReceipt: string; callSite: CppSourceSpan; proposed: CppFunctionObservation | null;
    receipt: string | null; reason: string | null }[] = [];
  const references: Reference[] = [];

  function receipt(stepRef: string, ref: string, typeStep: EvidenceProjection["typeStep"], resultRef: string | null = null,
    outcome: "success" | "failed" | "partial" = "success") {
    evidence.push({ evidenceRef: ref, typeStep, scopeRef: request.file, observedRevision: evidence.length + 1, resultRef });
    actions.set(stepRef, { receipt: ref, outcome });
  }

  function choose(stage: Stage, definitions: readonly CppFunctionObservation[] = [], observation: Projection | null = null,
    rootCounts: { definitions: number; others: number } | null = null) {
    const options = stage === "observe" ? ["observe", "DEFER"] : stage === "terminal" ? ["RETURN", "DEFER"]
      : [...definitions.map(definition => definition.ref), "DEFER"];
    const stepRef = `${requestRef}:step:${modelSelections.length}`;
    const previous = modelSelections.at(-1);
    const action = previous && actions.get(previous.stepRef);
    const lastReceipt = action?.receipt ?? null;
    const skillRef = `cpp.references.${stage}`;
    const candidates: Candidate[] = options.map(option => ({
      candidateRef: option, goalRef, skillRef, optionSemantics: option.startsWith("decl@") ? stage === "scan" ? "SCAN_BODY" : "advance" : option,
      candidateKind: option === "DEFER" || option === "RETURN" ? "control" : "action",
      targetRef: option.startsWith("decl@") ? option : request.file, arguments: [], parameterProjection: [],
      bindingProjection: null, edgeRef: null, evidenceRefs: evidence.map(item => item.evidenceRef),
    }));
    const remaining = stage === "terminal" ? 0 : stage === "relation" ? limits.sites - attempts.length
      : stage === "scan" ? limits.scans - scans.length : 1;
    const context: StepContext = { contextId: stepRef, requestRef, stepId: stepRef, route,
      inputSchema: "nnanything.unified-step.v1", goal: { goalRef, kind: "verify", targetRef: `${request.file}:${request.name}`,
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: [] }, constraints: [] },
      state: { stateRef: stepRef, revision: evidence.length, facts: [], objectRefs: [request.file], evidence: [...evidence], conflicts: [] },
      action: { previousActionRef: previous?.selected ? `cpp.references.${previous.selected === "DEFER" ? "DEFER" : previous.stage}` : null,
        receiptRef: lastReceipt, outcome: action?.outcome ?? "none" },
      evaluation: { conditionStates: stage === "terminal" ? [{ conditionRef: "cpp.references.scope-closed",
        state: state.coverageClosed ? "satisfied" : "unsatisfied", evidence: [...evidence] }] : [], gaps: [] },
      skills, candidateGroup: { candidateGroupRef: stepRef, count: candidates.length, enumeration: "complete", candidates },
      executionPolicy: { remainingBudget: { state: "known", value: remaining, evidenceRefs: evidence.map(item => item.evidenceRef) },
        allowedEffects: ["read_only", "control"], authorizationRevision: 0 },
      missingProjections: [], bindingProjections: [], bindingEdges: [],
    };
    const vectors = encodeCppDirectCallGroup(context, thresholds, observation).map(row => {
      if (stage !== "declaration" && stage !== "scan") return row;
      const vector = [...row.vector];
      const missingMode = [...row.missingMode];
      const definition = definitions.find(item => item.ref === row.candidateRef);
      if (stage === "declaration" && rootCounts) {
        vector[46] = rootCounts.definitions;
        vector[47] = rootCounts.others;
        if (definition) {
          vector[44] = 1;
          vector[45] = Number(definition.name === request.name);
        }
        return { ...row, vector, missingMode: missingMode.filter(item => item.slotIndex !== 46 && item.slotIndex !== 47
          && (!definition || (item.slotIndex !== 44 && item.slotIndex !== 45))) };
      }
      if (stage === "scan") {
        vector[51] = definition && state.sourceBytes ? definition.declarationSpan.startByte / state.sourceBytes : -1;
        if (!definition) missingMode.push({ slotIndex: 51, block: "G6", fieldRef: "cpp.references.pendingPhysicalPosition",
          reason: "not_requested", fill: -1 });
      }
      return { ...row, vector, missingMode };
    });
    const decision = scoreTsJsSymbolGroup(vectors, tensors);
    const record = { stage, stepRef, previousStepRef: previous?.stepRef ?? null, receipt: lastReceipt, context, vectors,
      rawScores: decision.scores, selected: decision.selected?.candidateRef ?? null, reason: decision.reason };
    modelSelections.push(record);
    return record;
  }

  const opened = choose("observe");
  if (opened.selected !== "observe") return { ...common, status: "incomplete" as const,
    reasonCode: opened.reason ?? "CPP_MODEL_DEFERRED", declaration: null, references: [],
    trace: { stoppedAt: "source_select", reads: [], scans, attempts, coverageClosed: false } };

  const scanned = await readCppSource(request.repo, request.file, "direct-call", source => {
    state.sourceBytes = source.bytes.length;
    receipt(opened.stepRef, source.receipt, "syntax");
    const globals = source.inventory.candidates.filter(candidate => candidate.owner.length === 0);
    const definitions = globals.filter(candidate => candidate.hasBody === true);
    state.unscanned = definitions.length;
    const names = globals.filter(candidate => candidate.name === request.name);
    const namedDefinitionCount = names.filter(candidate => candidate.hasBody === true).length;
    const chose = choose("declaration", definitions, null, {
      definitions: Math.min(2, namedDefinitionCount), others: Math.min(2, names.length - namedDefinitionCount),
    });
    state.declarationProposal = definitions.find(definition => definition.ref === chose.selected) ?? null;
    if (state.declarationProposal?.name !== request.name || names.length !== 1) {
      state.reason = chose.reason ?? (state.declarationProposal ? "CPP_REFERENCE_DECLARATION_UNVERIFIED" : "CPP_REFERENCE_DECLARATION_UNRESOLVED");
      return;
    }
    state.declaration = state.declarationProposal;
    state.declarationReceipt = `${chose.stepRef}:attestation`;
    receipt(chose.stepRef, state.declarationReceipt, "receipt", state.declaration.ref);
    state.reason = source.inventory.boundaries[0] ?? null;
    for (const declaration of globals) {
      declarators.push(...cppReferenceDeclaratorBarriers(source, declaration).map(barrier => ({ ...barrier, declarationRef: declaration.ref })));
    }
    if (declarators.length > 0) state.reason ??= "CPP_REFERENCE_DECLARATOR_UNVERIFIED";
    const pending = new Map(definitions.map(definition => [definition.ref, definition]));
    for (;;) {
      if (pending.size === 0 || state.unscoredSites > 0) break;
      state.stop = "scan";
      if (scans.length === limits.scans) {
        state.reason ??= "CPP_REFERENCE_SCAN_BUDGET";
        break;
      }
      const selection = choose("scan", [...pending.values()]);
      const definition = selection.selected ? pending.get(selection.selected) : undefined;
      if (!definition) {
        state.reason ??= selection.reason ?? "CPP_REFERENCE_SCAN_DEFERRED";
        break;
      }
      pending.delete(definition.ref);
      state.unscanned = pending.size;
      const scan = { ...scanCppDirectCallBody(source, definition, "source-references"), definition, receipt: `${selection.stepRef}:scan` };
      scans.push(scan);
      receipt(selection.stepRef, scan.receipt, "syntax", definition.ref, scan.barriers.length ? "partial" : "success");
      if (scan.barriers.length > 0) state.reason ??= scan.barriers.some(barrier => barrier.kind.startsWith("opaque_"))
        ? "CPP_REFERENCE_DECLARATOR_UNVERIFIED" : "CPP_REFERENCE_BODY_UNVERIFIED";
      const sites = scan.sites.filter(site => site.name === request.name);
      for (const [index, site] of sites.entries()) {
        state.stop = "relation";
        if (attempts.length === limits.sites) {
          state.unscoredSites = sites.length - index;
          state.reason ??= "CPP_REFERENCE_SITE_BUDGET";
          break;
        }
        const { token } = site;
        const observation = observeCppDirectCall(source, { line: token.startLine, column: token.startColumn }, "site");
        const relation = choose("relation", observation.candidates, observation);
        const proposed = observation.candidates.find(candidate => candidate.ref === relation.selected) ?? null;
        const verification = proposed && observation.verify ? observation.verify(proposed) : null;
        const attestation = proposed ? `${relation.stepRef}:attestation` : null;
        const reason = observation.reason ?? relation.reason ?? verification ?? (proposed?.ref === state.declaration.ref ? null : "CPP_REFERENCE_PROPOSAL_UNVERIFIED");
        attempts.push({ scanReceipt: scan.receipt, callSite: token, proposed, receipt: attestation, reason });
        if (attestation) receipt(relation.stepRef, attestation, "receipt", proposed?.ref ?? null, reason === null ? "success" : "failed");
        if (reason === null && observation.callee) references.push({ file: request.file, declaration: state.declaration,
          caller: observation.callee.caller, callSite: token });
        else state.reason ??= reason;
      }
    }
    state.coverageClosed = state.reason === null && pending.size === 0 && state.unscoredSites === 0;
    if (state.coverageClosed) state.stop = "terminal";
    const terminal = choose("terminal");
    state.returned = terminal.selected === "RETURN";
    state.reason ??= terminal.reason ?? (state.returned ? null : "CPP_MODEL_DEFERRED");
  });
  const trace = { reads: scanned.reads, compiler: scanned.compiler, scans, attempts, declarators, declarationProposal: state.declarationProposal,
    declarationReceipt: state.declarationReceipt, unscanned: state.unscanned, unscoredSites: state.unscoredSites };
  if (scanned.status !== "observed") return { ...common, status: "incomplete" as const, reasonCode: scanned.reason,
    declaration: null, references: [], trace: { ...trace, stoppedAt: scanned.stoppedAt, coverageClosed: false } };
  const closed = state.coverageClosed && state.returned;
  return { ...common, status: closed ? "achieved" : references.length ? "partial" : "incomplete", reasonCode: state.reason,
    declaration: closed || references.length ? state.declaration : null, references,
    trace: { ...trace, stoppedAt: closed ? "complete" : state.stop, coverageClosed: state.coverageClosed } };
}
