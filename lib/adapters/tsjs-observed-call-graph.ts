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
import { observeTsJsCallGraphEntry, observeTsJsCallGraphCoverage, observeTsJsCallGraphScope } from "./cli/tsjs-symbol-table-adapter.js";
import { checkTsJsRelationConfiguration, confirmTsJsModelRelation, type TsJsRelationConfiguration } from "./cli/tsjs-code-index.js";
import {
  callGraphBodyCondition, callGraphCompletionCondition, callGraphStepCondition, closeCallGraphExpansion,
  createCallGraphCursor, nextCallGraphExpansion, nextCallGraphRelation,
  oneCallGraphWitness, openCallGraphExpansion, openCallGraphRelation, previousCallGraphExpansion, recordCallGraphOutcome,
  recordCallGraphScope, recordCallGraphSites, reusableCallGraphExpansion, reuseCallGraphExpansion, stopCallGraph,
  type CallGraphCursor, type CallGraphRequest, type CallGraphWitness, type ConfirmedCallGraphEdge,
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
const PROOF_KIND = "tsjs.call_graph.coverage_proof";
const PROOF_EVALUATOR = "tsjs.call_graph.coverage_evaluate";
const READ_KIND = "tsjs.call_graph.read_body";
const READ_SELECTOR = "tsjs.call_graph.read_body.select";

type BodyProof = Awaited<ReturnType<typeof observeTsJsCallGraphCoverage>> & {
  readonly outsideRootCallSiteRefs?: readonly string[];
};

interface ObservedExpansion {
  readonly declarationRef: string;
  readonly receiptRef: string;
  readonly sites: readonly {
    readonly callSiteRelationRef: string;
    readonly candidates: readonly {
      readonly bindingCandidateRef: string | null;
      readonly episode: RelationStepEpisode;
      readonly sourceTexts?: ReadonlyMap<string, string>;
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
  readonly entryAnchorText?: string;
  readonly observations?: readonly ObservedExpansion[];
  readonly proposeExpansion?: (input: {
    declarationRef: string;
    file: string;
    reachedDepth: number;
    witnessPathRef: string;
    proof: BodyProof;
    reusedEntryCallSiteRef?: string;
  }) => Promise<ObservedExpansion>;
  readonly scopeProofs: readonly { readonly scopeRef: string; readonly enumeratedRefs: readonly string[] }[];
  readonly verificationFiles?: readonly string[];
  readonly allowIsolatedLocalDiagnostics?: boolean;
  readonly limits?: RecursiveGoalLimits;
  readonly signal?: AbortSignal;
  readonly trace?: RecursiveGoalTraceOptions<GraphGoal, GraphState, GraphBindings, GraphEvidence, ModelEffect, ModelPayload, CallGraphCursor>;
  readonly onStepSelection?: TsJsStepSelectionObserver;
  readonly onConfigurationObserved?: (recheck: () => ReturnType<typeof checkTsJsRelationConfiguration>) => void;
  readonly initialConfiguration?: {
    readonly snapshot: TsJsRelationConfiguration;
    readonly metadataFiles: readonly string[];
  };
}

type Relations = Awaited<ReturnType<typeof loadTsJsObservedCallGraphRelations>>;
type Prepared = Awaited<ReturnType<Relations["prepare"]>>;
type RelationReceipt = ReturnType<Prepared["dependencies"]["adapter"]["validateAtomicReceipt"]>;
type LocalEvidence = RelationReceipt["evidence"][number];
type ModelPayload = Extract<NonNullable<RelationReceipt["sourceResult"]>, { tag: string }>["value"];
type ModelEffect = RelationReceipt["effect"]["confirmedEffects"][number];
type Confirmation = ReturnType<typeof confirmTsJsModelRelation>;

type GraphGoal = { readonly kind: typeof GRAPH_KIND; readonly repo: string; readonly graph: CallGraphRequest } | {
  readonly kind: typeof PROOF_KIND;
} | {
  readonly kind: typeof READ_KIND;
  readonly expansion: NonNullable<ReturnType<typeof nextCallGraphExpansion>>;
  readonly purpose: "expand" | "freshness";
  readonly cachedEntryEdge?: ConfirmedCallGraphEdge;
} | {
  readonly kind: typeof STEP_KIND;
  readonly pendingRelationRef: string;
  readonly candidateGroupRef: string;
  readonly parentStateRef: string;
  readonly parentWitnessPathRef: string;
};

interface GraphState {
  readonly lastBodyReadRef?: string;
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
  readonly kind: "coverage";
  readonly proof: Omit<BodyProof, "text">;
  readonly sites: Parameters<typeof recordCallGraphSites>[1]["sites"];
  readonly expansionRef?: string;
  readonly reachedDepth?: number;
  readonly witnessPathRef?: string;
} | {
  readonly kind: "body_receipt";
  readonly result: "current" | "changed" | "unavailable";
  readonly reason: string | null;
  readonly purpose: "expand" | "freshness";
  readonly expansionRef: string;
  readonly reachedDepth: number;
  readonly witnessPathRef: string;
} | {
  readonly kind: "scope";
  readonly scopeRef: string;
  readonly files: readonly string[];
} | {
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
  const { entryCallSiteRef } = request.graph;
  if (entryCallSiteRef !== undefined && (request.entryAnchorText === undefined || request.proposeExpansion === undefined)) {
    throw new TypeError("position-root graph requires the retained source and a live expansion");
  }
  const entry = await observeTsJsCallGraphEntry({
    repo, file: request.entryFile, scope: request.graph.scopeRefs, declarationRef: request.graph.entryDeclarationRef,
    language: isTypeScriptSourceName(request.entryFile) ? "typescript" : "javascript",
    ...(request.entryAnchorText === undefined ? {} : { expectedText: request.entryAnchorText }),
  });
  if (entry.status !== "observed") {
    throw Object.assign(new TypeError("call graph entry caller declaration is not observed"), { entryObservation: entry });
  }
  const { declaration } = entry;
  const rootGoal: GraphGoal = { kind: GRAPH_KIND, repo, graph: request.graph };
  const grants = new Set(["read_only"]);
  const trustedScopes = new Map<string, readonly string[]>();
  for (const proof of request.scopeProofs) {
    const files = await observeTsJsCallGraphScope(repo, proof.scopeRef);
    if (!isDeepStrictEqual([...proof.enumeratedRefs].sort(), files)) {
      throw new TypeError("call graph scope enumeration omits or invents source files");
    }
    trustedScopes.set(proof.scopeRef, files);
  }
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
  for (const [scopeRef, files] of trustedScopes) entryEvidence.push({
    id: JSON.stringify([request.requestId, "scope", scopeRef]), stateRef: request.entryWitness.stateRef,
    validity: "valid", payload: { kind: "scope", scopeRef, files },
  });

  const observations = new Map<string, {
    receiptRef: string;
    file: string;
    sites: Parameters<typeof recordCallGraphSites>[1]["sites"];
    complete: boolean;
    cachedEntryEdge?: ConfirmedCallGraphEdge;
  }>();
  const observedFileTexts = new Map<string, string>();
  if (request.entryAnchorText !== undefined) observedFileTexts.set(request.entryFile, request.entryAnchorText);
  const confirmedReadFiles = new Set<string>();
  const configuration: TsJsRelationConfiguration = request.initialConfiguration?.snapshot
    ?? { texts: new Map<string, string>(), presence: new Map<string, boolean>() };
  const compilerScopes = [...request.graph.scopeRefs, ...(request.initialConfiguration?.metadataFiles ?? [])];
  request.onConfigurationObserved?.(() => checkTsJsRelationConfiguration(repo, compilerScopes, configuration));
  const prepared = new Map<string, { relation: Prepared; targetRef: string; local: boolean; confirm: (judgement: boolean) => Confirmation }>();
  const relationRequestRefs = new Set<string>();
  function observationKey(declarationRef: string, reachedDepth: number): string {
    return entryCallSiteRef !== undefined && reachedDepth === 0 ? entryCallSiteRef : declarationRef;
  }

  async function registerObservation(
    observation: ObservedExpansion, stateRef: string,
    bodyRead?: {
      proof: BodyProof;
      expansion: NonNullable<ReturnType<typeof nextCallGraphExpansion>>;
      cachedEntryEdge?: ConfirmedCallGraphEdge;
    },
  ): Promise<EvidenceRecord<GraphEvidence>> {
    const key = observationKey(observation.declarationRef, bodyRead?.expansion.reachedDepth ?? 0);
    if (observations.has(key)) throw new TypeError("duplicate call graph observation");
    const file = observation.declarationRef.match(/^decl:(.*)#top:/)?.[1];
    if (!file) throw new TypeError("call graph caller declaration lacks a source file");
    const proof = bodyRead?.proof ?? await observeTsJsCallGraphCoverage({ repo, scope: request.graph.scopeRefs,
      file, declarationRef: observation.declarationRef });
    if (observedFileTexts.has(file) && observedFileTexts.get(file) !== proof.text) {
      throw new TypeError("call graph source changed during body observation");
    }
    observedFileTexts.set(file, proof.text);
    const cachedEdge = bodyRead?.cachedEntryEdge;
    const cachedSite = cachedEdge === undefined ? undefined : observations.get(entryCallSiteRef!)?.sites[0];
    if (cachedEdge !== undefined && cachedSite?.callSiteRelationRef !== cachedEdge.callSiteRelationRef) {
      throw new TypeError("call graph position-root reuse lacks its original candidate");
    }
    const provided = [...observation.sites.map(site => site.callSiteRelationRef),
      ...(cachedSite === undefined ? [] : [cachedSite.callSiteRelationRef])].sort();
    if (provided.some(site => !proof.callSiteRefs.includes(site))) {
      throw new TypeError("call graph caller declaration does not own the anchored call site");
    }
    const sites = cachedSite === undefined ? [] : [cachedSite];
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
        if (source.rawObservation.callerFile !== file) {
          throw new TypeError("call graph caller declaration does not own the anchored call site");
        }
        const localCall = requested.role === "local" ? proof.localCalls.find(call =>
          call.callSiteRef === site.callSiteRelationRef && call.declarationRef === requested.declarationRef) : undefined;
        if (requested.role === "local" && (localCall === undefined || targetFile !== file
          || source.rawObservation.bindingKind !== "local" || source.rawObservation.declarationRefs.length !== 1
          || source.rawObservation.declarationRefs[0] !== localCall.lexicalRef)) {
          throw new TypeError("call graph local hypothesis does not match the observed caller and lexical declaration");
        }
        for (const readFile of coveredFiles) {
          const text = candidate.sourceTexts?.get(readFile);
          if (text === undefined) {
            if (producer.mixedSourcePair !== undefined || localCall !== undefined) {
              throw new TypeError("call graph relation requires the producer source text");
            }
            continue;
          }
          const earlier = observedFileTexts.get(readFile);
          if (earlier !== undefined && earlier !== text) {
            throw new TypeError(`SOURCE_OBSERVATION_CHANGED: ${readFile}`);
          }
          observedFileTexts.set(readFile, text);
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
            admitReads(reads) {
              for (const { file, text } of reads) {
                const earlier = observedFileTexts.get(file);
                if (earlier !== undefined && earlier !== text) {
                  throw Object.assign(new Error(`call graph source changed before model read: ${file}`), {
                    code: "SOURCE_OBSERVATION_CHANGED",
                  });
                }
              }
              for (const { file, text } of reads) {
                confirmedReadFiles.add(file);
                observedFileTexts.set(file, text);
              }
            },
          }),
          ...(request.onStepSelection === undefined ? {} : { onStepSelection: request.onStepSelection }),
        }, localCall === undefined ? undefined : {
          ...requested, evidenceRefs: [...source.rawObservation.evidenceRefs, sourceReceipt.receiptId],
        });
        const bindingRef = relation.initialStateValue.context.candidateGroup.candidates
          .find(item => item.optionSemantics === "judge=true")?.bindingProjection?.symbolRef ?? null;
        if (bindingRef !== candidate.bindingCandidateRef) {
          throw new TypeError("call graph binding candidate does not match the observed relation");
        }
        const admittedReceipt = relation.admittedInitialEvidence.find(item => item.validity === "valid"
          && item.id === sourceReceipt.receiptId && item.payload.kind === "source_read_receipt");
        if (admittedReceipt === undefined) throw new TypeError("call graph candidate lacks its admitted source receipt");
        for (const file of coveredFiles) confirmedReadFiles.add(file);
        if (admittedReceipt.id === observation.receiptRef) {
          scopeObservation = {
            id: admittedReceipt.id, stateRef: request.entryWitness.stateRef, validity: "valid",
            payload: { kind: "source", declarationRef: observation.declarationRef, source: admittedReceipt.payload },
          };
        }
        prepared.set(pending, { relation, targetRef: requested.declarationRef, local: localCall !== undefined, confirm: judgement => confirmTsJsModelRelation({
          root: repo, coveredFiles: [...new Set([...confirmedReadFiles, ...(request.verificationFiles ?? [])])],
          callerFile: source.rawObservation.callerFile, callerDeclarationRef: observation.declarationRef,
          observedCallerText: proof.text, observedFileTexts, configuration, scopes: compilerScopes,
          onConfirmedSource: (file, text) => { observedFileTexts.set(file, text); },
          ...(producer.mixedSourcePair === undefined ? {} : { mixedSourcePair: producer.mixedSourcePair }),
          ...(localCall === undefined ? {} : { localCall }),
          allowIsolatedLocalDiagnostics: request.allowIsolatedLocalDiagnostics === true,
          targetFile, symbol: requested.name, observed: source, judgement,
          allowLocal: requested.role === "local" || requested.role === "shadow",
        }) });
        candidates.push({ pendingRelationRef: pending, bindingCandidateRef: candidate.bindingCandidateRef });
      }
      sites.push({ callSiteRelationRef: site.callSiteRelationRef, candidates });
    }
    if (scopeObservation === undefined && observation.sites.length > 0) throw new TypeError("call graph observation lacks its source receipt");
    const { text: _text, ...coverageProof } = proof;
    observations.set(key, { receiptRef: observation.receiptRef, file, sites,
      ...(cachedEdge === undefined ? {} : { cachedEntryEdge: cachedEdge }),
      complete: proof.unsupported.length === 0 && isDeepStrictEqual(proof.callSiteRefs, provided) });
    const expansion = bodyRead?.expansion;
    return { id: observation.receiptRef, stateRef, validity: "valid", payload: { kind: "coverage", proof: coverageProof, sites,
      ...(expansion === undefined ? {} : { expansionRef: expansion.entryRef,
        reachedDepth: expansion.reachedDepth, witnessPathRef: expansion.witnessPathRef }) } };
  }
  if (request.observations !== undefined && request.proposeExpansion !== undefined) {
    throw new TypeError("call graph cannot mix supplied and live expansion sources");
  }
  for (const observation of request.observations ?? []) {
    entryEvidence.push(await registerObservation(observation, request.entryWitness.stateRef));
  }
  const initialObservation = { stateId: request.entryWitness.stateRef, evidence: entryEvidence };
  const { evaluator: stepEvaluator, selector: stepSelector } = model;
  // Derivation owns the cursor. The evaluator only receives the committed state and evidence.
  let oneProof: {
    readonly witness: NonNullable<ReturnType<typeof oneCallGraphWitness>>;
    readonly conditionId: string;
    readonly stateRef: string;
  } | null = null;
  let committedAll: CallGraphCursor | null = null;
  const allCondition = callGraphCompletionCondition(request.requestId);
  function allEvidence(
    evidence: readonly EvidenceRecord<GraphEvidence>[], cursor = committedAll,
  ): string[] | null {
    if (cursor === null || cursor.coverage.status !== "complete") return null;
    const valid = evidence.filter(item => item.validity === "valid");
    const refs = new Set(request.entryWitness.evidenceRefs);
    for (const scope of cursor.ledgers.scope) {
      const source = valid.find(item => item.payload.kind === "scope" && item.payload.scopeRef === scope.scopeRef
        && isDeepStrictEqual(item.payload.files, [...scope.enumeratedRefs].sort()));
      if (!source) return null;
      refs.add(source.id);
    }
    for (const expansion of cursor.ledgers.expansions) {
      if (cursor.ledgers.depthBoundaries.some(boundary => boundary.declarationRef === expansion.declarationRef
        && boundary.reachedDepth === expansion.reachedDepth)) continue;
      const source = valid.find(item => expansion.receiptRefs.includes(item.id) && item.payload.kind === "coverage"
        && item.payload.proof.declarationRef === expansion.declarationRef
        && item.payload.proof.unsupported.length === 0
        && isDeepStrictEqual(item.payload.proof.callSiteRefs, [...expansion.callSiteRelationRefs].sort()));
      if (!source) return null;
      refs.add(source.id);
      if (request.proposeExpansion !== undefined) {
        const entry = cursor.frontier.find(item => item.entryRef === expansion.expansionRef);
        if (entry === undefined) return null;
        const checked = valid.find(item => item.id === bodyReceiptRef(entry, "freshness")
          && item.payload.kind === "body_receipt" && item.payload.result === "current");
        // Repeated expansions use the earlier committed body and freshness.
        if (checked === undefined && source.payload.kind === "coverage"
          && source.payload.expansionRef === expansion.expansionRef) return null;
        if (checked !== undefined) refs.add(checked.id);
      }
    }
    for (const relation of cursor.ledgers.relations) {
      if (relation.status !== "true" && relation.status !== "false") return null;
      const decision = valid.find(item => item.payload.kind === "decision" && item.payload.receiptRef === relation.receiptRef);
      if (!decision || !relation.evidenceRefs.some(ref => valid.some(item => item.id === ref
        && item.payload.kind === "confirmation" && item.payload.confirmation.reason === null))) return null;
      refs.add(decision.id);
      relation.evidenceRefs.forEach(ref => refs.add(ref));
    }
    for (const edge of cursor.ledgers.edgeOccurrences) edge.evidenceRefs.forEach(ref => refs.add(ref));
    for (const boundary of cursor.ledgers.depthBoundaries) boundary.evidenceRefs.forEach(ref => refs.add(ref));
    return [...refs].every(ref => valid.some(item => item.id === ref)) ? [...refs] : null;
  }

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

  function bodyReceiptRef(entry: NonNullable<ReturnType<typeof nextCallGraphExpansion>>, purpose: "expand" | "freshness") {
    return callGraphBodyCondition(entry.entryRef, purpose);
  }

  function dispatchBodyRead(cursor: CallGraphCursor, goal: Extract<GraphGoal, { kind: typeof READ_KIND }>): Awaited<ReturnType<GraphAdapter["derive"]>> {
    const { expansion } = goal;
    const original = goal.purpose === "expand" && entryCallSiteRef !== undefined && expansion.reachedDepth > 0
      && expansion.declarationRef === request.graph.entryDeclarationRef
      ? cursor.ledgers.edgeOccurrences.find(edge => edge.reachedDepth === 1
        && edge.parentDeclarationRef === request.graph.entryDeclarationRef)
      : undefined;
    const cachedEntryEdge = original === undefined || entryCallSiteRef === undefined ? undefined : {
      ...original, callSiteRelationRef: entryCallSiteRef, parentWitnessPathRef: expansion.witnessPathRef,
      reachedDepth: expansion.reachedDepth + 1,
      witnessPathRef: pathWitness(cursor, original.confirmedEdgeRef, expansion.reachedDepth + 1),
    };
    return { nextCursor: cursor, expansion: "more", conditions: [{
      id: bodyReceiptRef(expansion, goal.purpose),
      goal: cachedEntryEdge === undefined ? goal : { ...goal, cachedEntryEdge }, bindings: rootBindings,
      mode: "atomic", selectorId: READ_SELECTOR, evaluatorId: READ_KIND, satisfactionThreshold: 100,
      dependsOn: [], lifetime: "stage", activation: "required", allowedEffects: [...grants],
    }] };
  }

  const adapter: GraphAdapter = {
    validateRequest: async () => ({
      requestId: request.requestId, rootGoal, rootBindings, satisfactionThreshold: 100, state: initialState,
      rootEvaluatorId: GRAPH_EVALUATOR, rootSelectorId: GRAPH_SELECTOR, initialObservation, continuation: null,
      ...(request.limits === undefined ? {} : { limits: request.limits }),
    }),
    supports: ({ goal, skill }) => goal.kind === GRAPH_KIND ? skill.id === GRAPH_SKILL
      : goal.kind === READ_KIND ? skill.id === READ_KIND
        : goal.kind === STEP_KIND && skill.evaluatorId === stepEvaluator.id,
    evaluate: async ({ goal, state, conditions, evidence }) => {
      if (goal.kind === READ_KIND) {
        const ref = bodyReceiptRef(goal.expansion, goal.purpose);
        const observed = evidence.some(item => item.id === ref && item.validity === "valid" && item.payload.kind === "body_receipt");
        return { evaluatorId: READ_KIND, result: observed ? "satisfied" : "unknown",
          satisfaction: observed ? 100 : null, necessaryConditionsMet: observed, evidenceRefs: observed ? [ref] : [] };
      }
      if (goal.kind === PROOF_KIND || (goal.kind === GRAPH_KIND && request.graph.outcome === "all"
        && conditions.some(condition => condition.conditionId === allCondition && condition.fact === "satisfied"))) {
        const refs = allEvidence(evidence);
        if (refs !== null) return { evaluatorId: goal.kind === PROOF_KIND ? PROOF_EVALUATOR : GRAPH_EVALUATOR, result: "satisfied", satisfaction: 100,
          necessaryConditionsMet: true, evidenceRefs: refs };
      }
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
        evaluatorId: goal.kind === GRAPH_KIND ? GRAPH_EVALUATOR : goal.kind === PROOF_KIND ? PROOF_EVALUATOR : stepEvaluator!.id,
        result: "unknown", satisfaction: null, necessaryConditionsMet: false, evidenceRefs: [],
      };
    },
    select: async input => {
      if (input.goal.kind === GRAPH_KIND) return { kind: "selected", skillId: GRAPH_SKILL };
      if (input.goal.kind === READ_KIND) return { kind: "selected", skillId: READ_KIND };
      if (input.goal.kind !== STEP_KIND) throw new TypeError("coverage proof has no execution");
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
          const observation = next === null ? undefined : observations.get(observationKey(next.declarationRef, next.reachedDepth));
          const repeated = next !== null && reusableCallGraphExpansion(cursor, next) !== null;
          if (next !== null && next.remainingDepth > 0 && observation === undefined && !repeated
            && request.proposeExpansion !== undefined
            && !input.evidence.some(item => item.id === bodyReceiptRef(next, "expand") && item.validity === "valid")) {
            return dispatchBodyRead(cursor, { kind: READ_KIND, expansion: next, purpose: "expand" });
          }
          if (next === null || (next.remainingDepth > 0 && observation === undefined && !repeated)) {
            if (next === null && request.graph.outcome === "all" && allEvidence(input.evidence, cursor) !== null) {
              committedAll = cursor;
              return { nextCursor: cursor, expansion: "closed", conditions: [{
                id: allCondition, goal: { kind: PROOF_KIND }, bindings: rootBindings,
                mode: "composite", selectorId: GRAPH_SELECTOR, evaluatorId: PROOF_EVALUATOR,
                satisfactionThreshold: 100, dependsOn: [], lifetime: "persistent", activation: "required", allowedEffects: [],
              }] };
            }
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
            && item.payload.kind === "coverage" && item.payload.proof.declarationRef === next.declarationRef);
          if (source === undefined) throw new TypeError("call graph expansion lacks its accepted source receipt");
          cursor = recordCallGraphSites(cursor, { ...observation!, stateRef: source.stateRef });
        }
        const next = nextCallGraphRelation(cursor);
        if (next === null) {
          const active = cursor.frontier.find(item => item.status === "active")!;
          const opening = observations.get(observationKey(active.declarationRef, active.reachedDepth))!;
          if (!opening.complete) {
            return { conditions: [], nextCursor: cursor, expansion: "closed" };
          }
          if (request.proposeExpansion === undefined) {
            const current = await observeTsJsCallGraphCoverage({ repo, scope: request.graph.scopeRefs,
              file: opening.file, declarationRef: active.declarationRef }).catch((error: unknown) => {
              if (!(error instanceof TypeError)) throw error;
              return null;
            });
            if (current === null || current.text !== observedFileTexts.get(opening.file)) {
              return { conditions: [], nextCursor: cursor, expansion: "closed" };
            }
          } else {
            const receipt = input.evidence.find(item => item.id === bodyReceiptRef(active, "freshness")
              && item.validity === "valid");
            if (receipt === undefined) return dispatchBodyRead(cursor, { kind: READ_KIND, expansion: active, purpose: "freshness" });
            if (receipt.payload.kind !== "body_receipt" || receipt.payload.result !== "current") {
              return { conditions: [], nextCursor: cursor, expansion: "closed" };
            }
          }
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
      if (input.goal.kind === READ_KIND) {
        const { expansion, purpose, cachedEntryEdge } = input.goal;
        const ref = bodyReceiptRef(expansion, purpose);
        const stateRef = JSON.stringify([ref, "state"]);
        const evidence: EvidenceRecord<GraphEvidence>[] = [];
        const file = expansion.declarationRef.match(/^decl:(.*)#top:/)?.[1];
        if (!file) throw new TypeError("call graph caller declaration lacks a source file");
        let result: "current" | "changed" | "unavailable" = "current";
        let reason: string | null = null;
        try {
          const proof = await observeTsJsCallGraphCoverage({ repo, scope: request.graph.scopeRefs,
            file, declarationRef: expansion.declarationRef,
            confined: purpose === "freshness" && [...(configuration.workspaceLinks?.values() ?? [])].some(link => link.caller === file) });
          const knownText = observedFileTexts.get(file);
          const configurationIssue = checkTsJsRelationConfiguration(repo, compilerScopes, configuration);
          if (knownText !== undefined && proof.text !== knownText) {
            result = "changed";
            reason = "SOURCE_OBSERVATION_CHANGED";
          } else if (configurationIssue !== null) {
            result = "changed";
            reason = configurationIssue;
          } else if (purpose === "expand") {
            let bodyProof: BodyProof = proof;
            if (entryCallSiteRef !== undefined && expansion.reachedDepth === 0) {
              if (!proof.callSiteRefs.includes(entryCallSiteRef)) {
                throw new TypeError("call graph caller declaration does not own the anchored call site");
              }
              bodyProof = {
                ...proof,
                callSiteRefs: [entryCallSiteRef],
                outsideRootCallSiteRefs: proof.callSiteRefs.filter(site => site !== entryCallSiteRef),
                unsupported: proof.unsupported.filter(site => site === entryCallSiteRef),
                namedImports: proof.namedImports.filter(site => site.callSiteRef === entryCallSiteRef),
                localCalls: proof.localCalls.filter(site => site.callSiteRef === entryCallSiteRef),
              };
            }
            const observation = await request.proposeExpansion!({ declarationRef: expansion.declarationRef, file,
              reachedDepth: expansion.reachedDepth, witnessPathRef: expansion.witnessPathRef, proof: bodyProof,
              ...(cachedEntryEdge === undefined ? {} : { reusedEntryCallSiteRef: cachedEntryEdge.callSiteRelationRef }) });
            evidence.push(await registerObservation(observation, stateRef, { proof: bodyProof, expansion,
              ...(cachedEntryEdge === undefined ? {} : { cachedEntryEdge }) }));
          }
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          result = "unavailable";
          reason = error.message;
        }
        evidence.push({ id: ref, stateRef, validity: "valid",
          payload: { kind: "body_receipt", result, reason, purpose, expansionRef: expansion.entryRef,
            reachedDepth: expansion.reachedDepth, witnessPathRef: expansion.witnessPathRef } });
        return { runId: null, executorInvoked: true, outcome: "succeeded", sourceResult: null,
          newState: { id: stateRef, value: { ...input.state, lastBodyReadRef: ref } }, evidence,
          executionErrors: [], verificationErrors: [], effect: {
            knowledge: "known", confirmedEffects: [{ effect: "read_only", source: READ_KIND }], receiptRef: ref,
          } };
      }
      if (input.goal.kind !== STEP_KIND) throw new TypeError("call graph expansion is a composite step");
      const pending = input.goal.pendingRelationRef;
      const { relation, confirm, local: localHypothesis } = prepared.get(pending)!;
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
      let completion = relation.assess(receipt.newState.value, localEvidence);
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
      const rawJudgement = receipt.sourceResult.value.executionReceipt.terminalJudgement;
      const proposal = localHypothesis
        ? rawJudgement === "judge=true" ? true : rawJudgement === "judge=false" ? false : null
        : completion.queryCompletion === "complete_true" ? true : completion.queryCompletion === "complete_false" ? false : null;
      if (proposal !== null) {
        const confirmation = confirm(proposal);
        confirmationReason = confirmation.reason;
        const confirmationRef = JSON.stringify([pending, "confirmation", decisionReceiptRef]);
        evidence.push({ id: confirmationRef, stateRef, validity: "valid", payload: { kind: "confirmation", confirmation } });
        completionEvidenceRefs.push(confirmationRef);
        if (localHypothesis && proposal && confirmationReason === null) {
          completion = { predictedJudgement: "true", queryCompletion: "complete_true",
            positiveRootSatisfied: true, positiveRootGaps: [], evidenceRefs: completion.evidenceRefs };
        }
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
      const improved = before.lastBodyReadRef !== after.lastBodyReadRef
        || before.last?.payload.executionReceipt.receiptId !== after.last?.payload.executionReceipt.receiptId;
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
    }, { id: READ_KIND, version: "1", mode: "atomic", capability: READ_KIND, evaluatorId: READ_KIND,
      requiredEffects: ["read_only"], allowedEffects: ["read_only"], retry: "never", effectClass: "read_only",
    }, ...model.skills],
    enabledEvaluators: [{
      id: GRAPH_EVALUATOR, goalType: GRAPH_KIND, thresholdContract: "0..100", allowsPartialSatisfaction: false,
    }, { id: PROOF_EVALUATOR, goalType: PROOF_KIND, thresholdContract: "0..100", allowsPartialSatisfaction: false },
    { id: READ_KIND, goalType: READ_KIND, thresholdContract: "0..100", allowsPartialSatisfaction: false },
    { ...stepEvaluator, goalType: STEP_KIND }],
    selectors: [{
      id: GRAPH_SELECTOR, skillIds: [GRAPH_SKILL],
    }, { id: READ_SELECTOR, skillIds: [READ_KIND] }, stepSelector],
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
  } else if (committedAll !== null && isDeepStrictEqual(cursor, committedAll)
    && request.graph.outcome === "all" && outcome === "completed"
    && stopReason === "root_evaluation"
    && report.rootEvaluation.state === "evaluated" && report.rootEvaluation.result === "satisfied") {
    stop = { reason: "frontier_exhausted", sourceRef: acceptedRoot.requestId, receiptRef: null, errorRef: null };
  } else {
    return result;
  }
  const stopped = stopCallGraph(cursor, stop);
  const projectRoot = <Frame extends { readonly frameId: string; readonly cursor: CallGraphCursor | null }>(frame: Frame) =>
    frame.frameId === acceptedRoot.rootFrameId ? { ...frame, cursor: stopped } : frame;
  const continuation = report.continuation === null ? null : {
    ...report.continuation, frames: report.continuation.frames.map(projectRoot), stack: report.continuation.stack.map(projectRoot),
  };
  return { ...result, report: { ...report, frames: report.frames.map(projectRoot), continuation } };
}
