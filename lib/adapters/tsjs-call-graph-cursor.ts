import type { Ref } from "../training/unified-encoder.js";

export interface CallGraphRequest {
  readonly entryDeclarationRef: Ref;
  readonly entryCallSiteRef?: Ref;
  readonly scopeRefs: readonly Ref[];
  readonly maxDepth: number;
  readonly outcome: "one" | "all";
}

export interface CallGraphWitness {
  readonly stateRef: Ref;
  readonly witnessPathRef: Ref;
  readonly evidenceRefs: readonly Ref[];
}

interface FrontierEntry {
  readonly entryRef: Ref;
  readonly declarationRef: Ref;
  readonly reachedDepth: number;
  readonly remainingDepth: number;
  readonly witnessPathRef: Ref;
  readonly stateRef: Ref;
  readonly status: "pending" | "active" | "closed";
}

interface VisitedExpansion {
  readonly expansionRef: Ref;
  readonly declarationRef: Ref;
  readonly reachedDepth: number;
  readonly stateRef: Ref;
  readonly witnessPathRef: Ref;
  readonly disposition: "expanded" | "depth_boundary" | "execution_failed" | "unsupported";
  readonly receiptRef: Ref | null;
}

export interface CallGraphActiveObligation {
  readonly expansionRef: Ref;
  readonly declarationRef: Ref;
  readonly reachedDepth: number;
  readonly callSiteRelationRef: Ref;
  readonly pendingRelationRef: Ref;
  readonly candidateGroupRef: Ref;
  readonly decisionReceiptRef: Ref | null;
}

interface ScopeCursorRecord {
  readonly scopeRef: Ref;
  readonly cursorRef: Ref;
  readonly status: "open" | "closed" | "failed";
  readonly enumeratedRefs: readonly Ref[];
  readonly nextRef: Ref | null;
}

interface ModuleLedgerRecord {
  readonly moduleRef: Ref;
  readonly contentRevision: number;
  readonly stateRef: Ref | null;
  readonly status: "unread" | "observed" | "conflicting" | "failed" | "unsupported";
  readonly receiptRef: Ref | null;
}

export interface CallGraphPendingRelation {
  readonly pendingRelationRef: Ref;
  readonly bindingCandidateRef: Ref | null;
}

export interface CallGraphObservedSite {
  readonly callSiteRelationRef: Ref;
  readonly candidates: readonly CallGraphPendingRelation[];
}

interface CallSiteLedgerRecord {
  readonly callSiteRelationRef: Ref;
  readonly pendingRelationRefs: readonly Ref[];
  readonly terminalRelationRefs: readonly Ref[];
  readonly gapRefs: readonly Ref[];
  readonly status: "open" | "closed" | "incomplete";
}

export interface CallGraphRelationRecord extends CallGraphPendingRelation {
  readonly callSiteRelationRef: Ref;
  readonly status: "pending" | "true" | "false" | "unknown" | "coverage" | "execution";
  readonly confirmedEdgeRef: Ref | null;
  readonly unknownReason: CallGraphUnknownReason | null;
  readonly evidenceRefs: readonly Ref[];
  readonly receiptRef: Ref | null;
}

interface ExpansionLedgerRecord {
  readonly expansionRef: Ref;
  readonly declarationRef: Ref;
  readonly reachedDepth: number;
  readonly status: "not_started" | "in_progress" | "closed" | "failed";
  readonly callSiteRelationRefs: readonly Ref[];
  readonly receiptRefs: readonly Ref[];
}

interface EdgeOccurrenceRecord extends CallGraphWitness {
  readonly edgeOccurrenceRef: Ref;
  readonly confirmedEdgeRef: Ref;
  readonly parentDeclarationRef: Ref;
  readonly calleeDeclarationRef: Ref;
  readonly reachedDepth: number;
  readonly receiptRef: Ref;
}

interface DepthBoundaryRecord {
  readonly boundaryRef: Ref;
  readonly declarationRef: Ref;
  readonly reachedDepth: number;
  readonly maxDepth: number;
  readonly witnessPathRef: Ref;
  readonly evidenceRefs: readonly Ref[];
}

type CallGraphUnknownReason =
  | "not_observed" | "evidence_insufficient" | "conflicting" | "unsupported" | "dynamic_undecidable";

export interface CallGraphGap {
  readonly gapRef: Ref;
  readonly kind:
    | CallGraphUnknownReason | "out_of_scope" | "coverage_incomplete"
    | "execution_failed" | "budget_exhausted" | "cancelled";
  readonly ownerRef: Ref;
  readonly pendingRelationRef: Ref | null;
  readonly declarationRef: Ref | null;
  readonly reachedDepth: number | null;
  readonly stateRef: Ref | null;
  readonly evidenceRefs: readonly Ref[];
  readonly receiptRef: Ref | null;
  readonly errorRef: Ref | null;
  readonly terminal: boolean;
}

interface CallGraphCoverage {
  readonly status: "open" | "complete" | "partial" | "failed" | "cancelled";
  readonly frontierClosed: boolean;
  readonly scopeClosed: boolean;
  readonly activeGroup: boolean;
  readonly truncatedCount: number;
  readonly failedCount: number;
  readonly openGapRefs: readonly Ref[];
}

interface CallGraphStop {
  readonly reason: "frontier_exhausted" | "one_satisfied" | "execution_failed" | "budget_exhausted" | "cancelled";
  readonly sourceRef: Ref;
  readonly receiptRef: Ref | null;
  readonly errorRef: Ref | null;
}

interface CallGraphLedgers {
  readonly scope: readonly ScopeCursorRecord[];
  readonly modules: readonly ModuleLedgerRecord[];
  readonly callSites: readonly CallSiteLedgerRecord[];
  readonly relations: readonly CallGraphRelationRecord[];
  readonly expansions: readonly ExpansionLedgerRecord[];
  readonly edgeOccurrences: readonly EdgeOccurrenceRecord[];
  readonly depthBoundaries: readonly DepthBoundaryRecord[];
}

/** The domain cursor persists references to actual runtime state and receipts. */
export interface CallGraphCursor {
  readonly schema: "nnanything.call-graph-cursor.v1";
  readonly requestRef: Ref;
  readonly request: CallGraphRequest;
  readonly frontier: readonly FrontierEntry[];
  readonly active: CallGraphActiveObligation | null;
  readonly visited: readonly VisitedExpansion[];
  readonly ledgers: CallGraphLedgers;
  readonly gaps: readonly CallGraphGap[];
  readonly coverage: CallGraphCoverage;
  readonly stop: CallGraphStop | null;
}

type GraphState = Omit<CallGraphCursor, "coverage">;

function isCoverageGap(gap: CallGraphGap): boolean {
  return !gap.terminal || gap.kind === "coverage_incomplete" || gap.kind === "out_of_scope";
}

export function callGraphCoverage(state: GraphState): CallGraphCoverage {
  const frontierClosed = state.frontier.every(entry => entry.status === "closed");
  const scopeClosed = state.ledgers.scope.every(scope => scope.status === "closed");
  const activeGroup = state.active !== null;
  const openGapRefs = state.gaps.filter(isCoverageGap).map(gap => gap.gapRef);
  const failedCount = state.gaps.filter(gap => gap.kind === "execution_failed").length;
  let status: CallGraphCoverage["status"];
  if (state.stop?.reason === "cancelled") status = "cancelled";
  else if (state.stop?.reason === "execution_failed") status = "failed";
  else if (frontierClosed && scopeClosed && !activeGroup && openGapRefs.length === 0 && failedCount === 0
    && state.stop?.reason !== "budget_exhausted") status = "complete";
  else status = state.stop === null ? "open" : "partial";
  return {
    status, frontierClosed, scopeClosed, activeGroup, failedCount, openGapRefs,
    truncatedCount: state.gaps.filter(gap => gap.kind === "coverage_incomplete").length,
  };
}

function withCoverage(state: GraphState): CallGraphCursor {
  return { ...state, coverage: callGraphCoverage(state) };
}

type Update = Partial<Pick<CallGraphCursor, "frontier" | "active" | "visited" | "gaps" | "stop">>
  & { ledgers?: Partial<CallGraphLedgers> };

function update(cursor: CallGraphCursor, next: Update): CallGraphCursor {
  return withCoverage({ ...cursor, ...next, ledgers: { ...cursor.ledgers, ...next.ledgers } });
}

function ensureRunning(cursor: CallGraphCursor): void {
  if (cursor.stop !== null) throw new TypeError("call graph traversal is already stopped");
}

function frontierEntry(
  requestRef: Ref, declarationRef: Ref, reachedDepth: number, maxDepth: number, witness: CallGraphWitness,
): FrontierEntry {
  return {
    entryRef: `${requestRef}:expansion:${reachedDepth}:${declarationRef}`,
    declarationRef,
    reachedDepth,
    remainingDepth: maxDepth - reachedDepth,
    witnessPathRef: witness.witnessPathRef,
    stateRef: witness.stateRef,
    status: "pending",
  };
}

function assertWitness(witness: CallGraphWitness): void {
  if (!witness.stateRef || !witness.witnessPathRef || witness.evidenceRefs.length === 0) {
    throw new TypeError("a confirmed call graph path requires state and evidence references");
  }
}

export function createCallGraphCursor(
  requestRef: Ref, request: CallGraphRequest, entryWitness: CallGraphWitness,
): CallGraphCursor {
  if (!requestRef || !request.entryDeclarationRef || !Number.isSafeInteger(request.maxDepth)
    || (request.entryCallSiteRef !== undefined && !request.entryCallSiteRef)
    || request.maxDepth < 0 || (request.outcome !== "one" && request.outcome !== "all")
    || request.scopeRefs.length === 0 || request.scopeRefs.some(scope => !scope)
    || new Set(request.scopeRefs).size !== request.scopeRefs.length) {
    throw new TypeError("invalid call graph request");
  }
  assertWitness(entryWitness);
  const scope = request.scopeRefs.map((scopeRef, index): ScopeCursorRecord => ({
    scopeRef, cursorRef: `${requestRef}:scope:${index}`, status: "open", enumeratedRefs: [], nextRef: null,
  }));
  const entry = frontierEntry(requestRef, request.entryDeclarationRef, 0, request.maxDepth, entryWitness);
  const cursor = withCoverage({
    schema: "nnanything.call-graph-cursor.v1",
    requestRef,
    request: { ...request, scopeRefs: [...request.scopeRefs] },
    frontier: [entry],
    active: null, visited: [], gaps: [], stop: null,
    ledgers: { scope, modules: [], callSites: [], relations: [], expansions: [], edgeOccurrences: [], depthBoundaries: [] },
  });
  // The preflight witness is already available. A zero-depth request never
  // opens a source work item or asks the caller to supply that witness again.
  return request.maxDepth === 0 ? enterExpansion(cursor, entry, entryWitness.evidenceRefs) : cursor;
}

/** Only the source observer can attest that it exhausted an admitted scope. */
export function recordCallGraphScope(
  cursor: CallGraphCursor, scopeRef: Ref,
  observation: Pick<ScopeCursorRecord, "enumeratedRefs" | "nextRef"> & (
    | { readonly status: "open" | "closed" }
    | { readonly status: "failed"; readonly stateRef: Ref; readonly receiptRef: Ref; readonly errorRef: Ref }
  ),
): CallGraphCursor {
  ensureRunning(cursor);
  const scope = cursor.ledgers.scope.find(item => item.scopeRef === scopeRef);
  if (scope?.status !== "open" || (observation.status === "closed" && observation.nextRef !== null)) {
    throw new TypeError("invalid call graph scope observation");
  }
  let gaps = cursor.gaps;
  if (observation.status === "failed") {
    if (!observation.stateRef || !observation.receiptRef || !observation.errorRef) {
      throw new TypeError("call graph scope failure requires its original state, receipt and error");
    }
    gaps = [...gaps, {
      gapRef: `${scope.cursorRef}:gap`, kind: "execution_failed", ownerRef: scope.cursorRef,
      pendingRelationRef: null, declarationRef: null, reachedDepth: null, stateRef: observation.stateRef,
      evidenceRefs: [], receiptRef: observation.receiptRef, errorRef: observation.errorRef, terminal: true,
    }];
  }
  return update(cursor, { gaps, ledgers: { scope: cursor.ledgers.scope.map(item =>
    item === scope ? {
      ...item, status: observation.status, nextRef: observation.nextRef,
      enumeratedRefs: [...new Set([...item.enumeratedRefs, ...observation.enumeratedRefs])],
    } : item) } });
}

export function nextCallGraphExpansion(cursor: CallGraphCursor): FrontierEntry | null {
  if (cursor.stop !== null || cursor.frontier.some(entry => entry.status === "active")) return null;
  return cursor.frontier.filter(entry => entry.status === "pending")
    .sort((left, right) => left.reachedDepth - right.reachedDepth
      || (left.entryRef < right.entryRef ? -1 : left.entryRef > right.entryRef ? 1 : 0))[0] ?? null;
}

export function callGraphBodyCondition(expansionRef: string, purpose: "expand" | "freshness") {
  return JSON.stringify([expansionRef, "tsjs.call_graph.read_body", purpose]);
}

export function callGraphCompletionCondition(requestRef: string) {
  return JSON.stringify([requestRef, "all-coverage"]);
}

function activeExpansion(cursor: CallGraphCursor): ExpansionLedgerRecord {
  ensureRunning(cursor);
  const expansion = cursor.ledgers.expansions.find(entry => entry.status === "in_progress");
  if (expansion === undefined) throw new TypeError("call graph has no active expansion");
  return expansion;
}

export function openCallGraphExpansion(cursor: CallGraphCursor, entryRef: Ref): CallGraphCursor {
  ensureRunning(cursor);
  const entry = nextCallGraphExpansion(cursor);
  if (entry?.entryRef !== entryRef) throw new TypeError("call graph expansion is not at the frontier head");
  if (entry.remainingDepth !== 0) return enterExpansion(cursor, entry, []);
  const witness = cursor.ledgers.edgeOccurrences.find(edge => edge.witnessPathRef === entry.witnessPathRef
    && edge.reachedDepth === entry.reachedDepth && edge.calleeDeclarationRef === entry.declarationRef);
  if (witness?.stateRef !== entry.stateRef || witness.evidenceRefs.length === 0) {
    throw new TypeError("depth boundary requires its observed path");
  }
  return enterExpansion(cursor, entry, witness.evidenceRefs);
}

function enterExpansion(
  cursor: CallGraphCursor, entry: FrontierEntry, depthWitnessEvidence: readonly Ref[],
): CallGraphCursor {
  const { entryRef, declarationRef, reachedDepth, stateRef, witnessPathRef } = entry;
  const boundary = entry.remainingDepth === 0;
  const expansion: ExpansionLedgerRecord = {
    expansionRef: entryRef, declarationRef, reachedDepth,
    status: boundary ? "closed" : "in_progress", callSiteRelationRefs: [], receiptRefs: [],
  };
  return update(cursor, {
    frontier: cursor.frontier.map(row => row === entry ? { ...row, status: boundary ? "closed" : "active" } : row),
    visited: [...cursor.visited, {
      expansionRef: entryRef, declarationRef, reachedDepth, stateRef, witnessPathRef, receiptRef: null,
      disposition: boundary ? "depth_boundary" : "expanded",
    }],
    ledgers: {
      expansions: [...cursor.ledgers.expansions, expansion],
      ...(boundary ? { depthBoundaries: [...cursor.ledgers.depthBoundaries, {
        boundaryRef: `${entryRef}:depth-boundary`, declarationRef, reachedDepth,
        maxDepth: cursor.request.maxDepth, witnessPathRef, evidenceRefs: [...depthWitnessEvidence],
      }] } : {}),
    },
  });
}

export function recordCallGraphSites(cursor: CallGraphCursor, observation: {
  readonly stateRef: Ref;
  readonly receiptRef: Ref;
  readonly sites: readonly CallGraphObservedSite[];
  readonly cachedEntryEdge?: ConfirmedCallGraphEdge;
}): CallGraphCursor {
  const expansion = activeExpansion(cursor);
  if (!observation.stateRef || !observation.receiptRef || expansion.receiptRefs.length > 0) {
    throw new TypeError("call graph expansion already has a source observation or receipt is missing");
  }
  if (cursor.request.entryCallSiteRef !== undefined && expansion.reachedDepth === 0
    && (observation.sites.length > 1
      || observation.sites.some(site => site.callSiteRelationRef !== cursor.request.entryCallSiteRef))) {
    throw new TypeError("position-root coverage can contain only the anchored call");
  }
  const sites = [...cursor.ledgers.callSites];
  const relations = [...cursor.ledgers.relations];
  const siteRefs = new Set(sites.map(item => item.callSiteRelationRef));
  const relationRefs = new Set(relations.map(item => item.pendingRelationRef));
  const cachedEdge = observation.cachedEntryEdge;
  const cachedRelation = cachedEdge === undefined ? undefined : cursor.ledgers.relations.find(relation =>
    relation.callSiteRelationRef === cursor.request.entryCallSiteRef && relation.confirmedEdgeRef === cachedEdge.confirmedEdgeRef
    && relation.status === "true" && relation.receiptRef === cachedEdge.receiptRef);
  const cachedOccurrence = cachedEdge === undefined ? undefined : cursor.ledgers.edgeOccurrences.find(edge =>
    edge.confirmedEdgeRef === cachedEdge.confirmedEdgeRef && edge.reachedDepth === 1);
  if (cachedEdge !== undefined && (cachedRelation === undefined || cachedOccurrence === undefined
    || expansion.reachedDepth === 0 || expansion.declarationRef !== cursor.request.entryDeclarationRef
    || observation.sites[0]?.callSiteRelationRef !== cursor.request.entryCallSiteRef
    || cachedOccurrence.stateRef !== cachedEdge.stateRef
    || cachedEdge.evidenceRefs.some(ref => !cachedOccurrence.evidenceRefs.includes(ref)))) {
    throw new TypeError("position-root reuse requires the same committed root call evidence");
  }
  for (const site of observation.sites) {
    if (cachedRelation !== undefined && site.callSiteRelationRef === cachedRelation.callSiteRelationRef) {
      if (site.candidates.length !== 1 || site.candidates[0]!.pendingRelationRef !== cachedRelation.pendingRelationRef
        || site.candidates[0]!.bindingCandidateRef !== cachedRelation.bindingCandidateRef) {
        throw new TypeError("position-root cached candidate identity changed");
      }
      continue;
    }
    const candidateRefs = new Set(site.candidates.map(candidate => candidate.bindingCandidateRef));
    if (!site.callSiteRelationRef || siteRefs.has(site.callSiteRelationRef) || site.candidates.length === 0
      || candidateRefs.size !== site.candidates.length
      || (candidateRefs.has(null) && site.candidates.length !== 1)) {
      throw new TypeError("invalid or duplicate call-site observation");
    }
    siteRefs.add(site.callSiteRelationRef);
    sites.push({
      callSiteRelationRef: site.callSiteRelationRef, status: "open",
      pendingRelationRefs: site.candidates.map(candidate => candidate.pendingRelationRef),
      terminalRelationRefs: [], gapRefs: [],
    });
    for (const candidate of site.candidates) {
      if (!candidate.pendingRelationRef || relationRefs.has(candidate.pendingRelationRef)) {
        throw new TypeError("duplicate or invalid pending call relation");
      }
      relationRefs.add(candidate.pendingRelationRef);
      relations.push({
        ...candidate, callSiteRelationRef: site.callSiteRelationRef, status: "pending",
        confirmedEdgeRef: null, unknownReason: null, evidenceRefs: [], receiptRef: null,
      });
    }
  }
  const reused = cachedRelation !== undefined && cachedEdge !== undefined
    ? witnessedEdge(cursor, expansion, cachedEdge, cachedRelation, cachedEdge.receiptRef) : undefined;
  return update(cursor, {
    ...reused,
    visited: cursor.visited.map(entry => entry.expansionRef === expansion.expansionRef
      ? { ...entry, stateRef: observation.stateRef, receiptRef: observation.receiptRef } : entry),
    ledgers: {
      ...reused?.ledgers,
      callSites: sites, relations,
      expansions: cursor.ledgers.expansions.map(item => item === expansion ? {
        ...item, receiptRefs: [observation.receiptRef, ...(cachedEdge === undefined ? [] : [cachedEdge.receiptRef])],
        callSiteRelationRefs: observation.sites.map(site => site.callSiteRelationRef),
      } : item),
    },
  });
}

export function nextCallGraphRelation(cursor: CallGraphCursor): CallGraphRelationRecord | null {
  if (cursor.stop !== null || cursor.active !== null) return null;
  const expansion = activeExpansion(cursor);
  const sites = new Set(expansion.callSiteRelationRefs);
  return cursor.ledgers.relations.find(relation =>
    relation.status === "pending" && sites.has(relation.callSiteRelationRef)) ?? null;
}

export function openCallGraphRelation(cursor: CallGraphCursor, pendingRelationRef: Ref, candidateGroupRef: Ref): CallGraphCursor {
  const expansion = activeExpansion(cursor);
  const next = nextCallGraphRelation(cursor);
  if (!candidateGroupRef || next?.pendingRelationRef !== pendingRelationRef) {
    throw new TypeError("call graph decision must select the next pending relation only");
  }
  return update(cursor, { active: {
    expansionRef: expansion.expansionRef, declarationRef: expansion.declarationRef,
    reachedDepth: expansion.reachedDepth, callSiteRelationRef: next.callSiteRelationRef,
    pendingRelationRef, candidateGroupRef, decisionReceiptRef: null,
  } });
}

export function callGraphStepCondition(pendingRelationRef: Ref, candidateGroupRef: Ref): Ref {
  return JSON.stringify(["call_graph_step", pendingRelationRef, candidateGroupRef]);
}

export interface ConfirmedCallGraphEdge extends CallGraphWitness {
  readonly confirmedEdgeRef: Ref;
  readonly calleeDeclarationRef: Ref;
  readonly parentWitnessPathRef: Ref;
  readonly reachedDepth: number;
  readonly callSiteRelationRef: Ref;
  readonly receiptRef: Ref;
}

type CallGraphModelOutcome = Readonly<{
  pendingRelationRef: Ref;
  candidateGroupRef: Ref;
  decisionReceiptRef: Ref;
  stateRef: Ref;
  evidenceRefs: readonly Ref[];
}> & (
  | { kind: "observe" | "advance"; nextCandidateGroupRef?: Ref }
  | { kind: "false" }
  | { kind: "true"; edge: ConfirmedCallGraphEdge }
  | { kind: "unknown"; reason: CallGraphUnknownReason }
  | { kind: "execution"; errorRef: Ref }
  | { kind: "coverage"; reason: "out_of_scope" | "coverage_incomplete" }
);

function witnessedEdge(
  cursor: CallGraphCursor, expansion: ExpansionLedgerRecord, edge: ConfirmedCallGraphEdge,
  relation: CallGraphRelationRecord, receiptRef: Ref,
): Pick<Update, "frontier"> & { ledgers: Pick<CallGraphLedgers, "edgeOccurrences"> } {
  assertWitness(edge);
  if (!edge.confirmedEdgeRef || !edge.calleeDeclarationRef) throw new TypeError("confirmed call identity is missing");
  const reachedDepth = expansion.reachedDepth + 1;
  const parent = cursor.frontier.find(entry => entry.entryRef === expansion.expansionRef);
  if (parent?.witnessPathRef !== edge.parentWitnessPathRef || reachedDepth !== edge.reachedDepth
    || edge.callSiteRelationRef !== relation.callSiteRelationRef || edge.receiptRef !== receiptRef) {
    throw new TypeError("confirmed call witness must link the observed parent path, call site and actual receipt");
  }
  const prior = cursor.ledgers.edgeOccurrences.find(item => item.confirmedEdgeRef === edge.confirmedEdgeRef);
  if (prior !== undefined && (prior.calleeDeclarationRef !== edge.calleeDeclarationRef
    || prior.parentDeclarationRef !== expansion.declarationRef)) throw new TypeError("confirmed call identity changed");
  if (reachedDepth > cursor.request.maxDepth || edge.witnessPathRef === cursor.frontier[0]?.witnessPathRef
    || cursor.ledgers.edgeOccurrences.some(item => item.witnessPathRef === edge.witnessPathRef
      || (item.confirmedEdgeRef === edge.confirmedEdgeRef && item.reachedDepth === reachedDepth))) {
    throw new TypeError("confirmed call requires a new depth-specific witness");
  }
  const occurrence: EdgeOccurrenceRecord = {
    confirmedEdgeRef: edge.confirmedEdgeRef, calleeDeclarationRef: edge.calleeDeclarationRef,
    witnessPathRef: edge.witnessPathRef, stateRef: edge.stateRef, evidenceRefs: [...edge.evidenceRefs],
    edgeOccurrenceRef: `${edge.confirmedEdgeRef}:depth:${reachedDepth}`,
    parentDeclarationRef: expansion.declarationRef, reachedDepth, receiptRef,
  };
  const alreadyScheduled = cursor.frontier.some(item =>
    item.declarationRef === edge.calleeDeclarationRef && item.reachedDepth === reachedDepth);
  const frontier = alreadyScheduled ? cursor.frontier : [...cursor.frontier,
    frontierEntry(cursor.requestRef, edge.calleeDeclarationRef, reachedDepth, cursor.request.maxDepth, edge)];
  return { frontier, ledgers: { edgeOccurrences: [...cursor.ledgers.edgeOccurrences, occurrence] } };
}

/** Consume the actual model/executor receipt. Source probing does not settle a relation. */
export function recordCallGraphOutcome(cursor: CallGraphCursor, outcome: CallGraphModelOutcome): CallGraphCursor {
  const expansion = activeExpansion(cursor);
  const active = cursor.active;
  if (active?.pendingRelationRef !== outcome.pendingRelationRef || active.candidateGroupRef !== outcome.candidateGroupRef
    || !outcome.decisionReceiptRef || !outcome.stateRef) {
    throw new TypeError("call graph receipt is not for the active candidate group");
  }
  const target = cursor.ledgers.relations.find(item => item.pendingRelationRef === outcome.pendingRelationRef)!;
  const evidenceRefs = [...new Set([...target.evidenceRefs, ...outcome.evidenceRefs])];
  if (outcome.kind === "observe" || outcome.kind === "advance") {
    const next = outcome.nextCandidateGroupRef;
    if (next !== undefined && (!next || next === active.candidateGroupRef)) {
      throw new TypeError("a subsequent call graph decision requires a new candidate group");
    }
    return update(cursor, {
      active: { ...active, candidateGroupRef: next ?? active.candidateGroupRef, decisionReceiptRef: outcome.decisionReceiptRef },
      ledgers: { relations: cursor.ledgers.relations.map(item => item === target
        ? { ...item, evidenceRefs, receiptRef: outcome.decisionReceiptRef } : item) },
    });
  }
  if ((outcome.kind === "true" || outcome.kind === "false") && evidenceRefs.length === 0) {
    throw new TypeError("confirmed judgement requires source evidence");
  }
  if (outcome.kind === "true") {
    const observed = new Set(evidenceRefs);
    if (outcome.edge.stateRef !== outcome.stateRef || outcome.edge.evidenceRefs.some(ref => !observed.has(ref))) {
      throw new TypeError("confirmed call witness does not belong to the actual judgement");
    }
    if (cursor.ledgers.relations.some(item => item.confirmedEdgeRef === outcome.edge.confirmedEdgeRef)) {
      throw new TypeError("confirmed call edge already belongs to another relation");
    }
  }
  const gap = outcome.kind === "unknown" || outcome.kind === "coverage" || outcome.kind === "execution"
    ? {
      gapRef: `${outcome.pendingRelationRef}:gap`, kind: outcome.kind === "execution" ? "execution_failed" as const : outcome.reason,
      ownerRef: active.callSiteRelationRef, pendingRelationRef: active.pendingRelationRef,
      declarationRef: active.declarationRef, reachedDepth: active.reachedDepth, stateRef: outcome.stateRef,
      evidenceRefs, receiptRef: outcome.decisionReceiptRef,
      errorRef: outcome.kind === "execution" ? outcome.errorRef : null,
      terminal: outcome.kind !== "coverage",
    } : null;
  if (outcome.kind === "execution" && !outcome.errorRef) {
    throw new TypeError("call graph execution gap requires its original error");
  }
  const status = outcome.kind;
  const relations = cursor.ledgers.relations.map((item): CallGraphRelationRecord => item === target
    ? {
      ...item, status, evidenceRefs, receiptRef: outcome.decisionReceiptRef,
      confirmedEdgeRef: outcome.kind === "true" ? outcome.edge.confirmedEdgeRef : null,
      unknownReason: outcome.kind === "unknown" ? outcome.reason : null,
    } : item);
  const callSites = cursor.ledgers.callSites.map((item): CallSiteLedgerRecord => {
    if (item.callSiteRelationRef !== active.callSiteRelationRef) return item;
    const terminalRelationRefs = [...item.terminalRelationRefs, outcome.pendingRelationRef];
    const incomplete = relations.some(relation => relation.callSiteRelationRef === item.callSiteRelationRef
      && (relation.status === "coverage" || relation.status === "execution"));
    return {
      ...item, terminalRelationRefs, gapRefs: gap === null ? item.gapRefs : [...item.gapRefs, gap.gapRef],
      status: terminalRelationRefs.length < item.pendingRelationRefs.length ? "open" : incomplete ? "incomplete" : "closed",
    };
  });
  const edge = outcome.kind === "true"
    ? witnessedEdge(cursor, expansion, outcome.edge, target, outcome.decisionReceiptRef) : null;
  return update(cursor, {
    ...(edge ?? {}), active: null, gaps: gap === null ? cursor.gaps : [...cursor.gaps, gap],
    ledgers: {
      ...edge?.ledgers, relations, callSites,
      expansions: cursor.ledgers.expansions.map(item => item === expansion
        ? { ...item, receiptRefs: [...item.receiptRefs, outcome.decisionReceiptRef] } : item),
    },
  });
}

export function previousCallGraphExpansion(cursor: CallGraphCursor): ExpansionLedgerRecord | null {
  return reusableCallGraphExpansion(cursor, activeExpansion(cursor));
}

export function reusableCallGraphExpansion(cursor: CallGraphCursor, expansion: { declarationRef: Ref; reachedDepth: number }) {
  return cursor.ledgers.expansions.find(item =>
    item.declarationRef === expansion.declarationRef && item.reachedDepth < expansion.reachedDepth
    && (cursor.request.entryCallSiteRef === undefined || item.reachedDepth !== 0)
    && item.status === "closed") ?? null;
}

export function reuseCallGraphExpansion(
  cursor: CallGraphCursor, witnesses: readonly ConfirmedCallGraphEdge[],
): CallGraphCursor {
  const expansion = activeExpansion(cursor);
  const prior = previousCallGraphExpansion(cursor);
  if (prior === null || expansion.receiptRefs.length > 0) throw new TypeError("no reusable call graph expansion");
  const expected = cursor.ledgers.relations.filter(relation =>
    prior.callSiteRelationRefs.includes(relation.callSiteRelationRef) && relation.status === "true");
  if (witnesses.length !== expected.length
    || new Set(witnesses.map(edge => edge.confirmedEdgeRef)).size !== expected.length) {
    throw new TypeError("every cached edge requires a depth-specific witness");
  }
  let current = cursor;
  for (const relation of expected) {
    const edge = witnesses.find(item => item.confirmedEdgeRef === relation.confirmedEdgeRef);
    if (edge === undefined || relation.receiptRef === null) throw new TypeError("unwitnessed cached call edge");
    const source = cursor.ledgers.edgeOccurrences.find(item =>
      item.confirmedEdgeRef === edge.confirmedEdgeRef && item.reachedDepth === prior.reachedDepth + 1);
    if (source?.stateRef !== edge.stateRef || edge.evidenceRefs.some(ref => !source.evidenceRefs.includes(ref))) {
      throw new TypeError("reused call witness requires its cached judgement evidence and state");
    }
    current = update(current, witnessedEdge(current, expansion, edge, relation, relation.receiptRef));
  }
  // The read was attempted at the first expansion. Its unresolved outcome also
  // limits this depth, with the original receipt and error kept intact.
  const unresolved = cursor.gaps.filter(gap => gap.reachedDepth === prior.reachedDepth
    && prior.callSiteRelationRefs.includes(gap.ownerRef)).map(gap => ({
    ...gap, gapRef: `${expansion.expansionRef}:${gap.gapRef}`, ownerRef: expansion.expansionRef,
    reachedDepth: expansion.reachedDepth,
  }));
  return update(current, {
    gaps: [...current.gaps, ...unresolved],
    ledgers: { expansions: current.ledgers.expansions.map(item => item === expansion ? {
      ...item, callSiteRelationRefs: prior.callSiteRelationRefs, receiptRefs: prior.receiptRefs,
    } : item) },
  });
}

export function closeCallGraphExpansion(cursor: CallGraphCursor): CallGraphCursor {
  const expansion = activeExpansion(cursor);
  if (expansion.receiptRefs.length === 0 || cursor.active !== null || nextCallGraphRelation(cursor) !== null) {
    throw new TypeError("call graph expansion has unobserved or pending relations");
  }
  return update(cursor, {
    frontier: cursor.frontier.map(entry => entry.entryRef === expansion.expansionRef
      ? { ...entry, status: "closed" } : entry),
    ledgers: { expansions: cursor.ledgers.expansions.map(item => item === expansion ? { ...item, status: "closed" } : item) },
  });
}

function hasCompleteCallPath(cursor: CallGraphCursor, edge: EdgeOccurrenceRecord): boolean {
  let next = edge;
  for (;;) {
    const relation = cursor.ledgers.relations.find(item => item.confirmedEdgeRef === next.confirmedEdgeRef);
    const site = cursor.ledgers.callSites.find(item => item.callSiteRelationRef === relation?.callSiteRelationRef);
    if (site?.status !== "closed") return false;
    if (next.reachedDepth === 1) return next.parentDeclarationRef === cursor.request.entryDeclarationRef;
    const parent = cursor.frontier.find(item => item.declarationRef === next.parentDeclarationRef
      && item.reachedDepth === next.reachedDepth - 1);
    const incoming = cursor.ledgers.edgeOccurrences.find(item => item.witnessPathRef === parent?.witnessPathRef);
    if (incoming?.reachedDepth !== next.reachedDepth - 1) return false;
    next = incoming;
  }
}

export function oneCallGraphWitness(cursor: CallGraphCursor): EdgeOccurrenceRecord | null {
  if (cursor.request.outcome !== "one" || cursor.active !== null) return null;
  return cursor.ledgers.edgeOccurrences.find(edge => hasCompleteCallPath(cursor, edge)) ?? null;
}

export function stopCallGraph(cursor: CallGraphCursor, stop: CallGraphStop): CallGraphCursor {
  ensureRunning(cursor);
  if (stop.reason === "frontier_exhausted" && (!cursor.coverage.frontierClosed || cursor.active !== null)) {
    throw new TypeError("cannot exhaust a call graph with graph work remaining");
  }
  if (stop.reason === "one_satisfied" && (cursor.request.outcome !== "one" || cursor.active !== null
    || !cursor.ledgers.edgeOccurrences.some(edge => edge.witnessPathRef === stop.sourceRef
      && edge.receiptRef === stop.receiptRef && hasCompleteCallPath(cursor, edge)))) {
    throw new TypeError("cannot satisfy a call graph without a requested witness");
  }
  if (stop.reason === "frontier_exhausted" || stop.reason === "one_satisfied") return update(cursor, { stop });
  if (stop.reason === "execution_failed" && !stop.errorRef) {
    throw new TypeError("failed call graph stop requires its original error");
  }
  const active = cursor.active;
  const activeSource = active !== null
    && (stop.sourceRef === active.callSiteRelationRef || stop.sourceRef === active.expansionRef
      || stop.sourceRef === active.pendingRelationRef);
  const entry = cursor.frontier.find(item => item.entryRef === (activeSource ? active.expansionRef : stop.sourceRef));
  const scope = cursor.ledgers.scope.find(item => item.cursorRef === stop.sourceRef);
  if (entry === undefined && scope === undefined && stop.sourceRef !== cursor.requestRef) {
    throw new TypeError("call graph stop requires its actual expansion or scope");
  }
  const ownerRef = activeSource ? active.callSiteRelationRef : stop.sourceRef;
  return update(cursor, { stop, gaps: [...cursor.gaps, {
    gapRef: `${ownerRef}:stop:${stop.reason}`, kind: stop.reason, ownerRef,
    pendingRelationRef: activeSource ? active.pendingRelationRef : null, declarationRef: entry?.declarationRef ?? null,
    reachedDepth: entry?.reachedDepth ?? null, stateRef: entry?.stateRef ?? null,
    evidenceRefs: [], receiptRef: stop.receiptRef, errorRef: stop.errorRef, terminal: false,
  }] });
}

export function evaluateCallGraphCursor(cursor: CallGraphCursor): "satisfied" | "unmet" | "unknown" {
  if (cursor.stop?.reason === "one_satisfied") return "satisfied";
  if (cursor.stop?.reason !== "frontier_exhausted") return "unknown";
  if (oneCallGraphWitness(cursor) !== null) return "satisfied";
  if (cursor.coverage.status !== "complete"
    || cursor.ledgers.relations.some(relation => relation.status === "unknown")) return "unknown";
  return cursor.request.outcome === "all" ? "satisfied" : "unmet";
}
