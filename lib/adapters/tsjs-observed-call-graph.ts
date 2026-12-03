import { isDeepStrictEqual } from "node:util";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type {
  AtomicReceipt, EvidenceRecord, RecursiveGoalAdapter, RecursiveGoalLimits, RecursiveGoalRequestEnvelope,
  RecursiveGoalResponse,
} from "../workflow/recursive-goal/contracts.js";
import { runRecursiveGoal } from "../workflow/recursive-goal/module.js";
import type { RecursiveGoalTraceOptions } from "../workflow/recursive-goal/trace.js";
import type { RelationStepEpisode } from "../training/unified-step-context-builder.js";
import { successfulProducerFiles } from "../training/unified-student-converter.js";
import {
  canonicalRepoFileFromModuleRef, isTypeScriptSourceName, type TsJsSymbolRecord,
} from "../filters/tsjs-symbol-table-policy.js";
import { observeTsJsCallGraphEntry, verifyTsJsAnchoredCallOwner } from "./cli/tsjs-symbol-table-adapter.js";
import { confirmTsJsModelRelation } from "./cli/tsjs-code-index.js";
import {
  callGraphStepCondition, closeCallGraphExpansion, createCallGraphCursor, nextCallGraphExpansion, nextCallGraphRelation,
  oneCallGraphWitness, openCallGraphExpansion, openCallGraphRelation, previousCallGraphExpansion, recordCallGraphOutcome,
  recordCallGraphScope, recordCallGraphSites, reuseCallGraphExpansion, stopCallGraph,
  type CallGraphCursor, type CallGraphRequest, type CallGraphWitness,
} from "./tsjs-call-graph-cursor.js";
import {
  createTsJsFileBackedStepExecutor, loadTsJsObservedCallGraphRelations,
  type TsJsRootCompletion, type TsJsStepSelectionObserver,
} from "./tsjs-unified-recursive.js";

const GRAPH_KIND = "tsjs.call_graph";
const STEP_KIND = "tsjs.call_graph.relation_step";
const GRAPH_SKILL = "tsjs.call_graph.expand";
const GRAPH_EVALUATOR = "tsjs.call_graph.evaluate";
const GRAPH_SELECTOR = "tsjs.call_graph.select";

interface ObservedExpansion {
  readonly declarationRef: string;
  readonly receiptRef: string;
  readonly sites: readonly {
    readonly callSiteRelationRef: string;
    readonly candidates: readonly {
      readonly bindingCandidateRef: string | null;
      readonly episode: RelationStepEpisode;
    }[];
  }[];
}

/** Observations and scope enumeration must already come from the admitted source producer. */
export interface TsJsObservedCallGraphRequest {
  readonly requestId: string;
  readonly repo: string;
  readonly entryFile: string;
  readonly graph: CallGraphRequest;
  readonly packagePath: string;
  readonly entryWitness: CallGraphWitness;
  readonly observations: readonly ObservedExpansion[];
  readonly scopeProofs: readonly { readonly scopeRef: string; readonly enumeratedRefs: readonly string[] }[];
  readonly limits?: RecursiveGoalLimits;
  readonly signal?: AbortSignal;
  readonly trace?: RecursiveGoalTraceOptions<GraphGoal, GraphState, GraphBindings, GraphEvidence, ModelEffect, ModelPayload, CallGraphCursor>;
  readonly onStepSelection?: TsJsStepSelectionObserver;
}

type Relations = Awaited<ReturnType<typeof loadTsJsObservedCallGraphRelations>>;
type Prepared = Awaited<ReturnType<Relations["prepare"]>>;
type RelationReceipt = ReturnType<Prepared["dependencies"]["adapter"]["validateAtomicReceipt"]>;
type LocalEvidence = RelationReceipt["evidence"][number];
type ModelPayload = Extract<NonNullable<RelationReceipt["sourceResult"]>, { tag: string }>["value"];
type ModelEffect = RelationReceipt["effect"]["confirmedEffects"][number];
type Confirmation = ReturnType<typeof confirmTsJsModelRelation>;

type GraphGoal = { readonly kind: typeof GRAPH_KIND; readonly repo: string; readonly graph: CallGraphRequest } | {
  readonly kind: typeof STEP_KIND;
  readonly pendingRelationRef: string;
  readonly candidateGroupRef: string;
  readonly parentStateRef: string;
  readonly parentWitnessPathRef: string;
};

interface GraphState {
  readonly last: {
    readonly pendingRelationRef: string;
    readonly completion: TsJsRootCompletion;
    readonly payload: ModelPayload;
    readonly decisionEvidenceRef: string;
    readonly actionEvidenceRefs: readonly string[];
    readonly confirmationReason: Confirmation["reason"];
    readonly localState: Prepared["initialStateValue"];
    readonly localEvidence: readonly LocalEvidence[];
  } | null;
}

type GraphEvidence = {
  readonly kind: "entry";
  readonly sourceRef: string;
  readonly declaration: TsJsSymbolRecord;
} | {
  readonly kind: "decision";
  readonly receiptRef: string;
} | {
  readonly kind: "source";
  readonly declarationRef: string;
  readonly source: LocalEvidence["payload"];
} | {
  readonly kind: "relation";
  readonly sourceRef: string;
  readonly sourceStateRef: string;
  readonly source: LocalEvidence["payload"];
} | {
  readonly kind: "confirmation";
  readonly confirmation: Confirmation;
};

type GraphBindings = Pick<Relations["binding"], "packageRef" | "modelId" | "version">;
type GraphAdapter = RecursiveGoalAdapter<
  GraphGoal, GraphState, GraphBindings, GraphEvidence, ModelEffect, ModelPayload, CallGraphCursor
>;

function pathWitness(cursor: CallGraphCursor, edgeRef: string, reachedDepth: number): string {
  // The frontier retains the parent witness without embedding its path in this ref.
  const ref = JSON.stringify([cursor.requestRef, edgeRef, reachedDepth]);
  return ref === cursor.frontier[0]?.witnessPathRef ? `witness:${ref}` : ref;
}

function within(base: string, file: string): boolean {
  const fromBase = relative(base, file);
  return !isAbsolute(fromBase) && fromBase !== ".." && !fromBase.startsWith(`..${sep}`);
}

function consumeRelation(
  cursor: CallGraphCursor, last: NonNullable<GraphState["last"]>, declarationRef: string,
): CallGraphCursor {
  const active = cursor.active;
  if (active?.pendingRelationRef !== last.pendingRelationRef) {
    throw new TypeError("call graph receipt does not belong to the active relation");
  }
  const receipt = last.payload.executionReceipt;
  const outcome = {
    pendingRelationRef: last.pendingRelationRef,
    candidateGroupRef: last.payload.observedPostState.candidateGroupRef,
    decisionReceiptRef: receipt.receiptId,
    stateRef: last.localState.stateRef,
    evidenceRefs: last.completion.evidenceRefs,
  };
  if (receipt.action === "submit_read" || receipt.action === "submit_observe") {
    if (last.localState.terminal) {
      return recordCallGraphOutcome(cursor, {
        ...outcome, kind: "coverage", reason: "coverage_incomplete", evidenceRefs: last.actionEvidenceRefs,
      });
    }
    return recordCallGraphOutcome(cursor, {
      ...outcome, kind: receipt.action === "submit_read" ? "advance" : "observe",
      evidenceRefs: last.actionEvidenceRefs,
      nextCandidateGroupRef: last.localState.candidateGroupRef,
    });
  }
  if (last.confirmationReason === "compiler_confirmation_failed") {
    return recordCallGraphOutcome(cursor, { ...outcome, kind: "coverage", reason: "coverage_incomplete" });
  }
  if (last.confirmationReason !== null) {
    return recordCallGraphOutcome(cursor, { ...outcome, kind: "unknown", reason: "evidence_insufficient" });
  }
  switch (last.completion.queryCompletion) {
    case "complete_true": {
      const parent = cursor.frontier.find(item => item.entryRef === active.expansionRef)!;
      const confirmedEdgeRef = JSON.stringify([active.callSiteRelationRef, declarationRef]);
      const reachedDepth = active.reachedDepth + 1;
      return recordCallGraphOutcome(cursor, {
        ...outcome, kind: "true", edge: {
          confirmedEdgeRef, calleeDeclarationRef: declarationRef,
          parentWitnessPathRef: parent.witnessPathRef, reachedDepth,
          witnessPathRef: pathWitness(cursor, confirmedEdgeRef, reachedDepth),
          stateRef: outcome.stateRef, evidenceRefs: outcome.evidenceRefs,
          callSiteRelationRef: active.callSiteRelationRef, receiptRef: outcome.decisionReceiptRef,
        },
      });
    }
    case "complete_false": return recordCallGraphOutcome(cursor, { ...outcome, kind: "false" });
    case "complete_unknown": return recordCallGraphOutcome(cursor, {
      ...outcome, kind: "unknown", reason: "evidence_insufficient",
    });
    default: return recordCallGraphOutcome(cursor, { ...outcome, kind: "coverage", reason: "coverage_incomplete" });
  }
}

/**
 * Runs admitted observations under one root. An unclassified engine stop remains
 * raw in the report, even when the graph's known frontier has drained.
 */
export async function runTsJsObservedCallGraph(
  request: TsJsObservedCallGraphRequest,
): Promise<RecursiveGoalResponse<GraphGoal, GraphState, GraphBindings, GraphEvidence, ModelEffect, ModelPayload, CallGraphCursor>> {
  const model = await loadTsJsObservedCallGraphRelations(request.packagePath);
  const { packageRef, modelId, version } = model.binding;
  const rootBindings = { packageRef, modelId, version };
  if (!isAbsolute(request.repo)) throw new TypeError("call graph repository must be absolute");
  const repo = resolve(request.repo);
  const scopePaths = request.graph.scopeRefs.map(scope => {
    const directory = resolve(repo, scope);
    if (isAbsolute(scope) || !within(repo, directory)) throw new TypeError("SOURCE_OUTSIDE_SCOPE: graph scope escapes the repository");
    return directory;
  });
  if (isAbsolute(request.entryFile) || !scopePaths.some(scope => within(scope, resolve(repo, request.entryFile)))) {
    throw new TypeError("SOURCE_OUTSIDE_SCOPE: graph entry is outside the accepted scope");
  }
  const declaration = await observeTsJsCallGraphEntry({
    repo, file: request.entryFile, scope: request.graph.scopeRefs, declarationRef: request.graph.entryDeclarationRef,
    language: isTypeScriptSourceName(request.entryFile) ? "typescript" : "javascript",
  });
  if (declaration === null) throw new TypeError("call graph entry caller declaration is not observed");
  const rootGoal: GraphGoal = { kind: GRAPH_KIND, repo, graph: request.graph };
  const grants = new Set(["read_only"]);
  const initialCursor = request.scopeProofs.reduce((cursor, proof) => {
    if (proof.enumeratedRefs.some(file => isAbsolute(file) || !within(resolve(repo, proof.scopeRef), resolve(repo, file)))) {
      throw new TypeError("SOURCE_OUTSIDE_SCOPE: scope enumeration contains an outside file");
    }
    return recordCallGraphScope(cursor, proof.scopeRef, {
      status: "closed", enumeratedRefs: proof.enumeratedRefs, nextRef: null,
    });
  }, createCallGraphCursor(request.requestId, request.graph, request.entryWitness));
  const initialState: GraphState = { last: null };
  const enumeratedFiles = request.scopeProofs.flatMap(proof => proof.enumeratedRefs);
  const entryEvidence: EvidenceRecord<GraphEvidence>[] = request.entryWitness.evidenceRefs.map(ref => ({
    id: ref, stateRef: request.entryWitness.stateRef, validity: "valid",
    payload: { kind: "entry", sourceRef: ref, declaration },
  }));

  const observations = new Map<string, { receiptRef: string; sites: Parameters<typeof recordCallGraphSites>[1]["sites"] }>();
  const prepared = new Map<string, { relation: Prepared; targetRef: string; confirm: (judgement: boolean) => Confirmation }>();
  const relationRequestRefs = new Set<string>();
  for (const observation of request.observations) {
    if (observations.has(observation.declarationRef)) throw new TypeError("duplicate call graph observation");
    const sites = [];
    let scopeObservation: EvidenceRecord<GraphEvidence> | undefined;
    for (const site of observation.sites) {
      const candidates = [];
      for (const candidate of site.candidates) {
        const episode = candidate.episode;
        const pending = episode.localCandidateCursor?.pendingRelationRef;
        const requested = episode.requestedDeclaration;
        const targetFile = canonicalRepoFileFromModuleRef(requested?.moduleRef ?? null);
        if (!pending || !requested?.declarationRef || !targetFile || episode.callSiteRef !== site.callSiteRelationRef || prepared.has(pending)
          || relationRequestRefs.has(episode.requestId)) {
          throw new TypeError("call graph candidate lacks its distinct anchored relation");
        }
        if (requested.declarationRef !== `decl:${targetFile}#top:${requested.name}`) {
          throw new TypeError("call graph target declaration does not match the requested file and symbol");
        }
        const sourceReceipt = episode.receipts?.find(receipt =>
          receipt.origin === "source_observation" && receipt.action === "read_source" && receipt.outcome === "success"
          && receipt.producerSource?.kind === "nnanything.tsjs.producer-source.lexical.v1");
        const source = sourceReceipt?.producerSource;
        if (sourceReceipt === undefined || source?.kind !== "nnanything.tsjs.producer-source.lexical.v1") {
          throw new TypeError("call graph candidate lacks its admitted source receipt");
        }
        const producer = source.producerRequest;
        const coveredFiles = successfulProducerFiles(producer, source.coverage);
        const files = [...producer.files, source.rawObservation.callerFile, source.rawObservation.sourceModuleFile, targetFile]
          .filter((file): file is string => file !== null);
        if (resolve(producer.repo) !== repo || files.some(file => isAbsolute(file)
          || !scopePaths.some(scope => within(scope, resolve(repo, file))))) {
          throw new TypeError("SOURCE_OUTSIDE_SCOPE: graph observation reads outside the accepted repository and scope");
        }
        if (!await verifyTsJsAnchoredCallOwner(
          producer, source.rawObservation.callerFile, site.callSiteRelationRef, observation.declarationRef,
        )) {
          throw new TypeError("call graph caller declaration does not own the anchored call site");
        }
        relationRequestRefs.add(episode.requestId);
        const admittedEpisode = episode.coverage == null ? episode : {
          ...episode, coverage: { ...episode.coverage, coveredModules: coveredFiles },
        };
        const relation = await model.prepare({
          requestId: episode.requestId, episodes: [admittedEpisode],
          grantedEffects: grants,
          executor: createTsJsFileBackedStepExecutor({
            sourceRoot: repo, files: [...new Set([...producer.files, ...enumeratedFiles])],
          }),
          ...(request.onStepSelection === undefined ? {} : { onStepSelection: request.onStepSelection }),
        });
        const bindingRef = relation.initialStateValue.context.candidateGroup.candidates
          .find(item => item.optionSemantics === "judge=true")?.bindingProjection?.symbolRef ?? null;
        if (bindingRef !== candidate.bindingCandidateRef) {
          throw new TypeError("call graph binding candidate does not match the observed relation");
        }
        const admittedReceipt = relation.admittedInitialEvidence.find(item => item.validity === "valid"
          && item.id === sourceReceipt.receiptId && item.payload.kind === "source_read_receipt");
        if (admittedReceipt === undefined) throw new TypeError("call graph candidate lacks its admitted source receipt");
        if (admittedReceipt.id === observation.receiptRef) {
          scopeObservation = {
            id: admittedReceipt.id, stateRef: request.entryWitness.stateRef, validity: "valid",
            payload: { kind: "source", declarationRef: observation.declarationRef, source: admittedReceipt.payload },
          };
        }
        prepared.set(pending, { relation, targetRef: requested.declarationRef, confirm: judgement => confirmTsJsModelRelation({
          root: repo, coveredFiles, callerFile: source.rawObservation.callerFile, callerDeclarationRef: observation.declarationRef,
          targetFile, symbol: requested.name, observed: source, judgement,
          allowLocal: requested.role === "local" || requested.role === "shadow",
        }) });
        candidates.push({ pendingRelationRef: pending, bindingCandidateRef: candidate.bindingCandidateRef });
      }
      sites.push({ callSiteRelationRef: site.callSiteRelationRef, candidates });
    }
    if (scopeObservation === undefined) throw new TypeError("call graph observation lacks its source receipt");
    entryEvidence.push(scopeObservation);
    observations.set(observation.declarationRef, { receiptRef: observation.receiptRef, sites });
  }
  const initialObservation = { stateId: request.entryWitness.stateRef, evidence: entryEvidence };
  const relationDependencies = prepared.values().next().value?.relation.dependencies;
  const stepEvaluator = relationDependencies?.enabledEvaluators[0];
  const stepSelector = relationDependencies?.selectors[0];
  // Derivation owns the cursor. The evaluator only receives the committed state and evidence.
  let oneProof: {
    readonly witness: NonNullable<ReturnType<typeof oneCallGraphWitness>>;
    readonly conditionId: string;
    readonly stateRef: string;
  } | null = null;

  function localStep(goal: Extract<GraphGoal, { kind: typeof STEP_KIND }>, state: GraphState, relation: Prepared) {
    if (goal.candidateGroupRef === relation.initialStateValue.candidateGroupRef) {
      return { state: relation.initialStateValue, evidence: relation.admittedInitialEvidence, continued: false };
    }
    const last = state.last;
    if (last?.pendingRelationRef !== goal.pendingRelationRef || last.localState.terminal
      || last.localState.candidateGroupRef !== goal.candidateGroupRef) {
      throw new TypeError("call graph decision has no matching observed relation state");
    }
    return { state: last.localState, evidence: last.localEvidence, continued: true };
  }

  function dispatchRelation(cursor: CallGraphCursor, stateRef: string): Awaited<ReturnType<GraphAdapter["derive"]>> {
    const active = cursor.active!;
    const parent = cursor.frontier.find(item => item.entryRef === active.expansionRef)!;
    return {
      nextCursor: cursor,
      expansion: "more",
      conditions: [{
        id: callGraphStepCondition(active.pendingRelationRef, active.candidateGroupRef),
        goal: {
          kind: STEP_KIND, pendingRelationRef: active.pendingRelationRef, candidateGroupRef: active.candidateGroupRef,
          parentStateRef: stateRef, parentWitnessPathRef: parent.witnessPathRef,
        },
        bindings: rootBindings, mode: "atomic", selectorId: stepSelector!.id, evaluatorId: stepEvaluator!.id,
        satisfactionThreshold: 100, dependsOn: [], lifetime: "stage", activation: "required",
        allowedEffects: [...grants],
      }],
    };
  }

  const adapter: GraphAdapter = {
    validateRequest: async () => ({
      requestId: request.requestId, rootGoal, rootBindings, satisfactionThreshold: 100, state: initialState,
      rootEvaluatorId: GRAPH_EVALUATOR, rootSelectorId: GRAPH_SELECTOR, initialObservation, continuation: null,
      ...(request.limits === undefined ? {} : { limits: request.limits }),
    }),
    supports: ({ goal, skill }) => goal.kind === GRAPH_KIND
      ? skill.id === GRAPH_SKILL : skill.evaluatorId === stepEvaluator?.id,
    evaluate: async ({ goal, state, conditions, evidence }) => {
      if (goal.kind === STEP_KIND && state.last?.pendingRelationRef === goal.pendingRelationRef
        && state.last.payload.observedPostState.candidateGroupRef === goal.candidateGroupRef) {
        return {
          evaluatorId: stepEvaluator!.id, result: "satisfied", satisfaction: 100,
          necessaryConditionsMet: true, evidenceRefs: [state.last.decisionEvidenceRef],
        };
      }
      const proof = oneProof;
      if (goal.kind === GRAPH_KIND && proof !== null && state.last?.localState.stateRef === proof.stateRef
        && conditions.some(condition => condition.conditionId === proof.conditionId && condition.fact === "satisfied")) {
        const { witness } = proof;
        const valid = evidence.filter(item => item.validity === "valid");
        const decision = valid.find(item => item.stateRef === witness.stateRef && item.payload.kind === "decision"
          && item.payload.receiptRef === witness.receiptRef);
        const checkedBinding = valid.some(item => item.stateRef === witness.stateRef && witness.evidenceRefs.includes(item.id)
          && item.payload.kind === "confirmation" && item.payload.confirmation.reason === null);
        if (decision !== undefined && checkedBinding && witness.evidenceRefs.every(ref => valid.some(item => item.id === ref))) {
          return { evaluatorId: GRAPH_EVALUATOR, result: "satisfied", satisfaction: 100,
            necessaryConditionsMet: true, evidenceRefs: [decision.id, ...witness.evidenceRefs] };
        }
      }
      return {
        evaluatorId: goal.kind === GRAPH_KIND ? GRAPH_EVALUATOR : stepEvaluator!.id,
        result: "unknown", satisfaction: null, necessaryConditionsMet: false, evidenceRefs: [],
      };
    },
    select: async input => {
      if (input.goal.kind === GRAPH_KIND) return { kind: "selected", skillId: GRAPH_SKILL };
      const { relation } = prepared.get(input.goal.pendingRelationRef)!;
      const step = localStep(input.goal, input.state, relation);
      return relation.dependencies.adapter.select({
        ...input, goal: relation.rootGoal, bindings: relation.rootBindings, state: step.state, evidence: step.evidence,
      });
    },
    derive: async input => {
      let cursor = input.cursor ?? initialCursor;
      if (cursor.active !== null) {
        const { pendingRelationRef, candidateGroupRef } = cursor.active;
        const last = input.state.last;
        const conditionId = callGraphStepCondition(pendingRelationRef, candidateGroupRef);
        const groupSettled = input.conditions.some(condition => condition.conditionId === conditionId && condition.fact === "satisfied");
        if (last === null || !groupSettled) return { conditions: [], nextCursor: cursor, expansion: "closed" };
        cursor = consumeRelation(cursor, last, prepared.get(last.pendingRelationRef)!.targetRef);
        if (cursor.active !== null) {
          return dispatchRelation(cursor, last.localState.stateRef);
        }
        const witness = oneCallGraphWitness(cursor);
        if (witness !== null) {
          oneProof = { witness, conditionId, stateRef: last.localState.stateRef };
          return { conditions: [], nextCursor: cursor, expansion: "closed" };
        }
      }
      for (;;) {
        if (!cursor.frontier.some(item => item.status === "active")) {
          const next = nextCallGraphExpansion(cursor);
          const observation = next === null ? undefined : observations.get(next.declarationRef);
          const repeated = next !== null && cursor.ledgers.expansions.some(item =>
            item.declarationRef === next.declarationRef && item.reachedDepth < next.reachedDepth && item.status === "closed");
          if (next === null || (next.remainingDepth > 0 && observation === undefined && !repeated)) {
            return { conditions: [], nextCursor: cursor, expansion: "closed" };
          }
          cursor = openCallGraphExpansion(cursor, next.entryRef);
          if (next.remainingDepth === 0) continue;
          const previous = previousCallGraphExpansion(cursor);
          if (previous !== null) {
            const witnesses = cursor.ledgers.edgeOccurrences.filter(edge =>
              edge.parentDeclarationRef === next.declarationRef && edge.reachedDepth === previous.reachedDepth + 1)
              .map(edge => ({
                ...edge, reachedDepth: next.reachedDepth + 1, parentWitnessPathRef: next.witnessPathRef,
                witnessPathRef: pathWitness(cursor, edge.confirmedEdgeRef, next.reachedDepth + 1),
                callSiteRelationRef: cursor.ledgers.relations.find(item => item.confirmedEdgeRef === edge.confirmedEdgeRef)!
                  .callSiteRelationRef,
              }));
            cursor = closeCallGraphExpansion(reuseCallGraphExpansion(cursor, witnesses));
            continue;
          }
          const source = input.evidence.find(item => item.id === observation!.receiptRef && item.validity === "valid"
            && item.payload.kind === "source" && item.payload.declarationRef === next.declarationRef);
          if (source === undefined) throw new TypeError("call graph expansion lacks its accepted source receipt");
          cursor = recordCallGraphSites(cursor, { ...observation!, stateRef: source.stateRef });
        }
        const next = nextCallGraphRelation(cursor);
        if (next === null) {
          cursor = closeCallGraphExpansion(cursor);
          continue;
        }
        const parent = cursor.frontier.find(item => item.status === "active")!;
        const { relation } = prepared.get(next.pendingRelationRef)!;
        return dispatchRelation(openCallGraphRelation(cursor, next.pendingRelationRef, relation.initialStateValue.candidateGroupRef),
          parent.stateRef);
      }
    },
    executeAtomic: async input => {
      if (input.goal.kind !== STEP_KIND) throw new TypeError("call graph expansion is a composite step");
      const pending = input.goal.pendingRelationRef;
      const { relation, confirm } = prepared.get(pending)!;
      const step = localStep(input.goal, input.state, relation);
      const local = relation.dependencies.adapter;
      const receipt = local.validateAtomicReceipt(await local.executeAtomic({
        ...input, goal: relation.rootGoal, bindings: relation.rootBindings, state: step.state, evidence: step.evidence,
      }));
      if (receipt.newState === null || receipt.outcome !== "succeeded" || !receipt.sourceResult
        || !("tag" in receipt.sourceResult)) return { ...receipt, newState: null };
      const stateRef = receipt.newState.id;
      const evidenceByRef = new Map([...step.evidence, ...receipt.evidence].map(item => [item.id, item]));
      const localEvidence = [...evidenceByRef.values()];
      const completion = relation.assess(receipt.newState.value, localEvidence);
      const previousEvidence = new Set(step.continued ? step.evidence.map(item => item.id) : []);
      const graphEvidenceRefs = new Map<string, string>();
      const evidence: EvidenceRecord<GraphEvidence>[] = [];
      for (const actual of localEvidence) {
        const id = JSON.stringify([pending, actual.id]);
        graphEvidenceRefs.set(actual.id, id);
        if (previousEvidence.has(actual.id)) continue;
        evidence.push({ id, stateRef, validity: actual.validity, payload: {
          kind: "relation", sourceRef: actual.id, sourceStateRef: actual.stateRef, source: actual.payload,
        } });
      }
      const decisionReceiptRef = receipt.sourceResult.value.executionReceipt.receiptId;
      const decisionEvidenceRef = JSON.stringify([pending, "receipt", decisionReceiptRef]);
      evidence.push({
        id: decisionEvidenceRef, stateRef, validity: "valid",
        payload: { kind: "decision", receiptRef: decisionReceiptRef },
      });
      const completionEvidenceRefs = completion.evidenceRefs.map(ref => graphEvidenceRefs.get(ref)!);
      let confirmationReason: Confirmation["reason"] = null;
      if (completion.queryCompletion === "complete_true" || completion.queryCompletion === "complete_false") {
        const confirmation = confirm(completion.queryCompletion === "complete_true");
        confirmationReason = confirmation.reason;
        const confirmationRef = JSON.stringify([pending, "confirmation", decisionReceiptRef]);
        evidence.push({ id: confirmationRef, stateRef, validity: "valid", payload: { kind: "confirmation", confirmation } });
        completionEvidenceRefs.push(confirmationRef);
      }
      return {
        ...receipt, evidence, newState: { id: stateRef, value: { last: {
          pendingRelationRef: pending, payload: receipt.sourceResult.value, decisionEvidenceRef, completion: {
            ...completion, evidenceRefs: completionEvidenceRefs,
          },
          confirmationReason,
          localState: receipt.newState.value, localEvidence,
          actionEvidenceRefs: receipt.evidence.filter(item => item.validity === "valid")
            .map(item => graphEvidenceRefs.get(item.id)!),
        } } },
      };
    },
    validateAtomicReceipt: raw => raw as AtomicReceipt<GraphState, GraphEvidence, ModelEffect, ModelPayload>,
    measureProgress: ({ before, after }) => {
      const improved = before.last?.payload.executionReceipt.receiptId !== after.last?.payload.executionReceipt.receiptId;
      return { improved, reason: improved ? "facts_improved" : "none", comparable: true };
    },
  };

  const envelope: RecursiveGoalRequestEnvelope = {
    schema: "nnanything.recursive-goal.request.v1", requestId: request.requestId, rootGoal, rootBindings,
    state: initialState, satisfactionThreshold: 100, rootEvaluatorId: GRAPH_EVALUATOR, rootSelectorId: GRAPH_SELECTOR,
    initialObservation,
    ...(request.limits === undefined ? {} : { limits: request.limits }),
  };
  const result = await runRecursiveGoal<GraphGoal, GraphState, GraphBindings, GraphEvidence, ModelEffect, ModelPayload, CallGraphCursor>(envelope, {
    adapter, grantedEffects: grants,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    ...(request.trace === undefined ? {} : { trace: request.trace }),
    comparators: { sameGoal: isDeepStrictEqual, sameBindings: isDeepStrictEqual, sameFacts: isDeepStrictEqual },
    enabledSkills: [{
      id: GRAPH_SKILL, version: "1", mode: "composite", capability: GRAPH_KIND, evaluatorId: GRAPH_EVALUATOR,
      requiredEffects: ["read_only"], allowedEffects: ["read_only"], retry: "never", effectClass: "read_only",
    }, ...relationDependencies?.enabledSkills ?? []],
    enabledEvaluators: [{
      id: GRAPH_EVALUATOR, goalType: GRAPH_KIND, thresholdContract: "0..100", allowsPartialSatisfaction: false,
    }, ...(stepEvaluator === undefined ? [] : [{ ...stepEvaluator, goalType: STEP_KIND }])],
    selectors: [{
      id: GRAPH_SELECTOR, skillIds: [GRAPH_SKILL],
    }, ...(stepSelector === undefined ? [] : [stepSelector])],
  });
  if (result.kind !== "run_result") return result;
  const { report, acceptedRoot } = result;
  const rootFrame = report.frames.find(frame => frame.frameId === acceptedRoot.rootFrameId);
  const cursor = rootFrame?.cursor;
  if (cursor == null) return result;
  const { outcome, stopReason } = report.control;
  let stop: Parameters<typeof stopCallGraph>[1];
  if (stopReason === "budget" || stopReason === "cancel") {
    stop = {
      reason: stopReason === "budget" ? "budget_exhausted" : "cancelled",
      sourceRef: acceptedRoot.requestId, receiptRef: null, errorRef: report.primaryErrorId,
    };
  } else if (request.graph.outcome === "one" && outcome === "completed" && stopReason === "root_evaluation"
    && report.rootEvaluation.state === "evaluated" && report.rootEvaluation.result === "satisfied") {
    const witness = oneCallGraphWitness(cursor);
    if (witness === null) return result;
    stop = {
      reason: "one_satisfied", sourceRef: witness.witnessPathRef, receiptRef: witness.receiptRef, errorRef: null,
    };
  } else {
    return result;
  }
  const stopped = stopCallGraph(cursor, stop);
  return { ...result, report: { ...report, frames: report.frames.map(frame => frame === rootFrame ? { ...frame, cursor: stopped } : frame) } };
}
