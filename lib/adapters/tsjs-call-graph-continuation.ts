import { isDeepStrictEqual } from "node:util";
import type {
  AcceptedRoot, RecursiveGoalStopReason, RemainingRequirement,
} from "../workflow/recursive-goal/contracts.js";
import {
  callGraphBodyCondition, callGraphCompletionCondition, callGraphCoverage, callGraphStepCondition,
  nextCallGraphExpansion, nextCallGraphRelation, stopCallGraph, type CallGraphCursor, type CallGraphObservedSite,
  type CallGraphRequest, type CallGraphWitness,
} from "./tsjs-call-graph-cursor.js";

type ScopeCursor = CallGraphCursor["ledgers"]["scope"][number];
type GraphRelation = CallGraphCursor["ledgers"]["relations"][number];
type Stop = NonNullable<CallGraphCursor["stop"]>;

interface PathEvidence extends CallGraphWitness {
  readonly declarationRef: string;
  readonly reachedDepth: number;
  readonly edge: {
    readonly confirmedEdgeRef: string;
    readonly parentWitnessPathRef: string;
    readonly callSiteRelationRef: string;
    readonly receiptRef: string;
  } | null;
}

interface CandidateGroupIdentity {
  readonly pendingRelationRef: string;
  readonly callSiteRelationRef: string;
}

type DecisionReceipt = { readonly candidateGroupRef: string; readonly evidenceRefs: readonly string[];
  readonly actionRef?: string } & (
  | { readonly kind: "observe" | "advance" | "true" | "false" }
  | { readonly kind: "unknown"; readonly reason: NonNullable<GraphRelation["unknownReason"]> }
  | { readonly kind: "coverage"; readonly reason: "coverage_incomplete" | "out_of_scope" }
  | { readonly kind: "execution"; readonly errorRef: string }
);

type RuntimeReceipt = { readonly stateRef: string } & (
  | { readonly kind: "source"; readonly expansionRef: string; readonly declarationRef: string;
    readonly sites: readonly CallGraphObservedSite[];
    readonly liveDispatch?: { readonly reachedDepth: number; readonly witnessPathRef: string } }
  | { readonly kind: "body_freshness"; readonly expansionRef: string;
    readonly reachedDepth: number; readonly witnessPathRef: string; readonly current: boolean }
  | { readonly kind: "scope_failure"; readonly scopeCursorRef: string; readonly errorRef: string }
  | DecisionReceipt
);

function groupFollowsReceipt(runtime: CallGraphContinuationRuntime, groupRef: string,
  group: CandidateGroupIdentity, previousRef: string, receipt: RuntimeReceipt): boolean {
  if (receipt.kind !== "observe" && receipt.kind !== "advance") return false;
  const state = runtime.stateGroups?.get(receipt.stateRef);
  const stage = runtime.stages?.get(callGraphStepCondition(group.pendingRelationRef, groupRef));
  return receipt.actionRef !== undefined && state?.candidateGroupRef === groupRef
    && state.previousReceiptRef === previousRef && state.previousActionRef === receipt.actionRef
    && stage?.candidateGroupRef === groupRef && stage.pendingRelationRef === group.pendingRelationRef
    && stage.stateRef === receipt.stateRef;
}

/** A read-only projection of the accepted root and existing runtime tables.
 * The adapter supplies it from runtime facts, independently of the saved cursor.
 */
export interface CallGraphContinuationRuntime {
  readonly acceptedRoot: Pick<AcceptedRoot<CallGraphRequest, unknown>, "requestId" | "rootFrameId" | "rootGoal">;
  readonly stopReason: RecursiveGoalStopReason;
  readonly stop: CallGraphCursor["stop"];
  readonly remainingRequirements: readonly RemainingRequirement[];
  readonly states: ReadonlySet<string>;
  readonly evidence: ReadonlySet<string>;
  readonly receipts: ReadonlyMap<string, RuntimeReceipt>;
  readonly witnesses: ReadonlyMap<string, PathEvidence>;
  readonly groups: ReadonlyMap<string, CandidateGroupIdentity>;
  /** The next group and action link projected from the committed State at each read result. */
  readonly stateGroups?: ReadonlyMap<string, { readonly candidateGroupRef: string;
    readonly previousReceiptRef: string; readonly previousActionRef: string }>;
  /** Stage definitions derived by this root, keyed by the actual engine condition ID. */
  readonly stages?: ReadonlyMap<string, { readonly candidateGroupRef: string;
    readonly pendingRelationRef: string; readonly stateRef: string }>;
  readonly bodyStages?: ReadonlyMap<string, { readonly expansionRef: string;
    readonly witnessPathRef: string; readonly purpose: "expand" | "freshness" }>;
  readonly completionStageRef?: string;
  /** An engine receipt committed at the stop before its graph derivation ran. */
  readonly committedDecision?: {
    readonly receiptRef: string;
    readonly stateRef: string;
    readonly conditionId: string;
    readonly conditionSettled: boolean;
  };
  readonly errors: ReadonlySet<string>;
  readonly scope: readonly ScopeCursor[];
}

type Check = (value: unknown) => boolean;
type Shape = Readonly<Record<string, Check>>;
const ref: Check = value => typeof value === "string" && value.length > 0;
const depth: Check = value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const flag: Check = value => typeof value === "boolean";
const list = (element: Check): Check => value => Array.isArray(value) && Array.from(value).every(element);
const refs = list(ref);
const nullable = (check: Check): Check => value => value === null || check(value);
const optionalRef = nullable(ref);
const choice = (...options: readonly string[]): Check => value => typeof value === "string" && options.includes(value);

function record(shape: Shape): Check {
  const fields = Object.entries(shape);
  return value => {
    if (typeof value !== "object" || value === null || Array.isArray(value)
      || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).length !== fields.length) return false;
    const row = value as Record<string, unknown>;
    return fields.every(([name, check]) => Object.hasOwn(row, name) && check(row[name]));
  };
}

const unknownReasons = ["not_observed", "evidence_insufficient", "conflicting", "unsupported", "dynamic_undecidable"];
const expansionIdentity = { declarationRef: ref, reachedDepth: depth };
const requestShape = { entryDeclarationRef: ref, scopeRefs: refs, maxDepth: depth, outcome: choice("one", "all") };
const hasSymbolRoot = record(requestShape);
const hasPositionRoot = record({ ...requestShape, entryCallSiteRef: ref });
const pathLink = { stateRef: ref, witnessPathRef: ref };
const scopeStatus = choice("open", "closed", "failed");
const stopReasons = {
  frontier_exhausted: "no_remaining_work",
  one_satisfied: "root_evaluation",
  execution_failed: "fatal_error",
  budget_exhausted: "budget",
  cancelled: "cancel",
} as const satisfies Readonly<Record<Stop["reason"], RecursiveGoalStopReason>>;
const readCursorShape = record({
  schema: choice("nnanything.call-graph-cursor.v1"),
  requestRef: ref,
  request: value => hasSymbolRoot(value) || hasPositionRoot(value),
  frontier: list(record({
    ...expansionIdentity, ...pathLink, entryRef: ref, remainingDepth: depth, status: choice("pending", "active", "closed"),
  })),
  active: nullable(record({
    ...expansionIdentity, expansionRef: ref, callSiteRelationRef: ref, pendingRelationRef: ref,
    candidateGroupRef: ref, decisionReceiptRef: optionalRef,
  })),
  visited: list(record({
    ...expansionIdentity, ...pathLink, expansionRef: ref,
    disposition: choice("expanded", "depth_boundary", "execution_failed", "unsupported"), receiptRef: optionalRef,
  })),
  ledgers: record({
    scope: list(record({ scopeRef: ref, cursorRef: ref, status: scopeStatus, enumeratedRefs: refs, nextRef: optionalRef })),
    modules: list(record({
      moduleRef: ref, contentRevision: depth, stateRef: optionalRef, receiptRef: optionalRef,
      status: choice("unread", "observed", "conflicting", "failed", "unsupported"),
    })),
    callSites: list(record({
      callSiteRelationRef: ref, pendingRelationRefs: refs, terminalRelationRefs: refs, gapRefs: refs,
      status: choice("open", "closed", "incomplete"),
    })),
    relations: list(record({
      pendingRelationRef: ref, bindingCandidateRef: optionalRef, callSiteRelationRef: ref, confirmedEdgeRef: optionalRef,
      unknownReason: nullable(choice(...unknownReasons)), evidenceRefs: refs, receiptRef: optionalRef,
      status: choice("pending", "true", "false", "unknown", "coverage", "execution"),
    })),
    expansions: list(record({
      ...expansionIdentity, expansionRef: ref, callSiteRelationRefs: refs, receiptRefs: refs,
      status: choice("not_started", "in_progress", "closed", "failed"),
    })),
    edgeOccurrences: list(record({
      ...pathLink, evidenceRefs: refs, receiptRef: ref, edgeOccurrenceRef: ref, confirmedEdgeRef: ref,
      parentDeclarationRef: ref, calleeDeclarationRef: ref, reachedDepth: depth,
    })),
    depthBoundaries: list(record({
      ...expansionIdentity, boundaryRef: ref, maxDepth: depth, witnessPathRef: ref, evidenceRefs: refs,
    })),
  }),
  gaps: list(record({
    gapRef: ref, kind: choice(...unknownReasons, "out_of_scope", "coverage_incomplete", "execution_failed",
      "budget_exhausted", "cancelled"),
    ownerRef: ref, pendingRelationRef: optionalRef, declarationRef: optionalRef, reachedDepth: nullable(depth),
    stateRef: optionalRef, evidenceRefs: refs, receiptRef: optionalRef, errorRef: optionalRef, terminal: flag,
  })),
  coverage: record({
    status: choice("open", "complete", "partial", "failed", "cancelled"), frontierClosed: flag,
    scopeClosed: flag, activeGroup: flag, truncatedCount: depth, failedCount: depth, openGapRefs: refs,
  }),
  stop: nullable(record({ reason: choice(...Object.keys(stopReasons)), sourceRef: ref, receiptRef: optionalRef, errorRef: optionalRef })),
});

function requireGraph(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new TypeError(`invalid call graph continuation: ${reason}`);
}

function sameRefs(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function indexRows<T>(rows: readonly T[], key: (row: T) => string, label: string): ReadonlyMap<string, T> {
  const indexed = new Map(rows.map(row => [key(row), row]));
  requireGraph(indexed.size === rows.length, `duplicate ${label}`);
  return indexed;
}

function checkRuntimeRefs(runtime: CallGraphContinuationRuntime, record: {
  readonly stateRef?: string | null;
  readonly receiptRef?: string | null;
  readonly evidenceRefs?: readonly string[];
  readonly errorRef?: string | null;
}): void {
  requireGraph(record.stateRef == null || runtime.states.has(record.stateRef), "unknown state reference");
  requireGraph(record.receiptRef == null || runtime.receipts.has(record.receiptRef), "unknown execution receipt");
  requireGraph(record.errorRef == null || runtime.errors.has(record.errorRef), "unknown execution error");
  requireGraph(record.evidenceRefs?.every(ref => runtime.evidence.has(ref)) ?? true, "unknown evidence reference");
}

function checkWitness(
  runtime: CallGraphContinuationRuntime, witnessPathRef: string, declarationRef: string, reachedDepth: number,
): PathEvidence {
  const witness = runtime.witnesses.get(witnessPathRef);
  requireGraph(witness?.witnessPathRef === witnessPathRef && witness.declarationRef === declarationRef
    && witness.reachedDepth === reachedDepth && witness.evidenceRefs.length > 0, "missing or mismatched path witness");
  checkRuntimeRefs(runtime, witness);
  return witness;
}

/** Read the saved domain cursor at the continuation boundary. */
export function restoreCallGraphCursor(value: unknown, runtime: CallGraphContinuationRuntime): CallGraphCursor {
  requireGraph(runtime.stopReason !== "root_evaluation", "completed root is not a resumable checkpoint");
  requireGraph(readCursorShape(value), "unsupported schema or field shape");
  const cursor = value as CallGraphCursor;
  const { request, ledgers, active, stop } = cursor;
  const root = runtime.acceptedRoot;
  requireGraph(cursor.requestRef === root.requestId && request.entryDeclarationRef === root.rootGoal.entryDeclarationRef
    && request.entryCallSiteRef === root.rootGoal.entryCallSiteRef
    && request.maxDepth === root.rootGoal.maxDepth && request.outcome === root.rootGoal.outcome
    && sameRefs(request.scopeRefs, root.rootGoal.scopeRefs), "request differs from accepted root");
  requireGraph(ledgers.scope.length === runtime.scope.length
    && sameRefs(request.scopeRefs, ledgers.scope.map(item => item.scopeRef))
    && new Set(request.scopeRefs).size === request.scopeRefs.length && request.scopeRefs.length > 0,
  "scope ledger differs from accepted scope");
  for (const [index, scope] of ledgers.scope.entries()) {
    const trusted = runtime.scope[index];
    requireGraph(trusted?.scopeRef === scope.scopeRef && trusted.cursorRef === scope.cursorRef
      && scope.cursorRef === `${cursor.requestRef}:scope:${index}` && trusted.status === scope.status
      && trusted.nextRef === scope.nextRef && sameRefs(scope.enumeratedRefs, trusted.enumeratedRefs),
    "scope differs from observed file enumeration");
  }

  const expansions = indexRows(ledgers.expansions, item => item.expansionRef, "expansion");
  const visited = indexRows(cursor.visited, item => item.expansionRef, "visited expansion");
  const frontier = indexRows(cursor.frontier, item => item.entryRef, "frontier entry");
  const sites = indexRows(ledgers.callSites, item => item.callSiteRelationRef, "call site");
  const relations = indexRows(ledgers.relations, item => item.pendingRelationRef, "pending relation");
  const edgePaths = indexRows(ledgers.edgeOccurrences, item => item.witnessPathRef, "edge path");
  const occurrences = indexRows(ledgers.edgeOccurrences, item => item.edgeOccurrenceRef, "edge occurrence");
  const confirmed = indexRows(ledgers.relations.filter(item => item.confirmedEdgeRef !== null),
    item => item.confirmedEdgeRef!, "confirmed edge");
  const boundaries = indexRows(ledgers.depthBoundaries, item => item.boundaryRef, "depth boundary");
  const gaps = indexRows(cursor.gaps, item => item.gapRef, "gap");
  indexRows(ledgers.modules, item => item.moduleRef, "module");
  for (const item of ledgers.modules) checkRuntimeRefs(runtime, item);

  const matchedGaps = new Set<string>();
  const requireGap = (expected: CallGraphCursor["gaps"][number], reason: string) => {
    requireGraph(isDeepStrictEqual(gaps.get(expected.gapRef), expected), reason);
    matchedGaps.add(expected.gapRef);
  };
  const scopeFailures = new Set<string>();
  const sourceOwners = new Map<string, string>();
  const entryBody = cursor.frontier.find(entry => entry.reachedDepth === 0);
  const freshness = new Map<string, boolean>();
  const pendingExpansion = nextCallGraphExpansion({ ...cursor, stop: null });
  const committed = runtime.committedDecision;
  let committedSeen = false;
  const decisionsByRelation = new Map<string, { ref: string; receipt: RuntimeReceipt & DecisionReceipt }[]>();
  const successorGroups = new Set(Array.from(runtime.stateGroups?.values() ?? [], state => state.candidateGroupRef));
  for (const [ref, receipt] of runtime.receipts) {
    checkRuntimeRefs(runtime, receipt);
    if (receipt.kind === "source") {
      const visit = visited.get(receipt.expansionRef);
      const live = receipt.liveDispatch;
      if (live !== undefined) {
        const entry = frontier.get(receipt.expansionRef);
        requireGraph(entry?.declarationRef === receipt.declarationRef && entry.reachedDepth === live.reachedDepth
          && entry.remainingDepth > 0 && entry.witnessPathRef === live.witnessPathRef,
        "live source observation differs from its frontier witness");
      }
      if (request.entryCallSiteRef !== undefined && receipt.expansionRef === entryBody?.entryRef) {
        requireGraph(receipt.sites.length <= 1 && receipt.sites.every(site => site.callSiteRelationRef === request.entryCallSiteRef),
          "position-root source includes a sibling call");
      }
      if (visit === undefined && live !== undefined) {
        requireGraph(pendingExpansion?.entryRef === receipt.expansionRef && stop !== null,
          "live source observation is not pending at the saved stop");
        continue;
      }
      requireGraph(visit?.receiptRef === ref, "completed source observation is missing");
      for (const site of receipt.sites) {
        const previous = sourceOwners.get(site.callSiteRelationRef);
        const anchored = site.callSiteRelationRef === request.entryCallSiteRef
          && receipt.declarationRef === request.entryDeclarationRef && visit.reachedDepth > 0
          && previous === entryBody?.entryRef && site.candidates.length === 1
          && relations.get(site.candidates[0]!.pendingRelationRef)?.status === "true";
        requireGraph(previous === undefined || anchored, "source observations repeat a call site");
        if (previous === undefined) sourceOwners.set(site.callSiteRelationRef, receipt.expansionRef);
      }
    } else if (receipt.kind === "body_freshness") {
      const entry = frontier.get(receipt.expansionRef);
      requireGraph(entry?.reachedDepth === receipt.reachedDepth && entry.witnessPathRef === receipt.witnessPathRef
        && visited.get(receipt.expansionRef)?.receiptRef != null && !freshness.has(receipt.expansionRef),
      "freshness receipt has no owning body observation");
      freshness.set(receipt.expansionRef, receipt.current);
    } else if (receipt.kind === "scope_failure") {
      const scope = ledgers.scope.find(item => item.cursorRef === receipt.scopeCursorRef);
      requireGraph(scope?.status === "failed" && !scopeFailures.has(scope.cursorRef), "scope failure has no owning enumeration");
      scopeFailures.add(scope.cursorRef);
      requireGap({
        gapRef: `${scope.cursorRef}:gap`, kind: "execution_failed", ownerRef: scope.cursorRef,
        pendingRelationRef: null, declarationRef: null, reachedDepth: null, stateRef: receipt.stateRef,
        evidenceRefs: [], receiptRef: ref, errorRef: receipt.errorRef, terminal: true,
      }, "scope failure lost its original receipt or error");
    } else {
      const group = runtime.groups.get(receipt.candidateGroupRef);
      const relation = group === undefined ? undefined : relations.get(group.pendingRelationRef);
      requireGraph(group !== undefined && relation?.callSiteRelationRef === group.callSiteRelationRef,
        "decision receipt has no owning relation");
      if (committed?.receiptRef === ref) {
        requireGraph((runtime.stopReason === "budget" || runtime.stopReason === "cancel" || runtime.stopReason === "step_boundary")
          && active?.pendingRelationRef === relation.pendingRelationRef && active.candidateGroupRef === receipt.candidateGroupRef
          && active.decisionReceiptRef !== ref && relation.status === "pending" && receipt.stateRef === committed.stateRef
          && committed.conditionId === callGraphStepCondition(active.pendingRelationRef, active.candidateGroupRef),
        "committed decision does not belong to the active graph step");
        committedSeen = true;
        continue;
      }
      const history = decisionsByRelation.get(relation.pendingRelationRef) ?? [];
      if (history.length === 0) decisionsByRelation.set(relation.pendingRelationRef, history);
      const previous = history.at(-1);
      if (previous === undefined) {
        requireGraph(!successorGroups.has(receipt.candidateGroupRef), "first candidate group cannot follow a prior receipt");
      } else {
        requireGraph(previous.receipt.kind === "observe" || previous.receipt.kind === "advance",
          "decision receipt follows a terminal result");
        requireGraph(previous.receipt.candidateGroupRef === receipt.candidateGroupRef
          ? !runtime.stateGroups?.has(previous.receipt.stateRef)
          : groupFollowsReceipt(runtime, receipt.candidateGroupRef, group, previous.ref, previous.receipt),
        "candidate group does not follow the previous read state");
      }
      history.push({ ref, receipt });
    }
  }
  requireGraph(committed === undefined || committedSeen, "committed decision receipt is missing");
  requireGraph(ledgers.scope.every(scope => scope.status !== "failed" || scopeFailures.has(scope.cursorRef)),
    "failed scope has no original scope failure receipt");

  const rootEntry = cursor.frontier[0];
  requireGraph(rootEntry?.reachedDepth === 0 && rootEntry.declarationRef === request.entryDeclarationRef,
    "missing root frontier entry");
  const owner = (declarationRef: string, reachedDepth: number) =>
    `${cursor.requestRef}:expansion:${reachedDepth}:${declarationRef}`;
  let activeExpansion: string | null = null;
  for (const entry of frontier.values()) {
    const expansion = expansions.get(entry.entryRef);
    const visit = visited.get(entry.entryRef);
    const boundary = boundaries.get(`${entry.entryRef}:depth-boundary`);
    const witness = checkWitness(runtime, entry.witnessPathRef, entry.declarationRef, entry.reachedDepth);
    requireGraph(entry.entryRef === owner(entry.declarationRef, entry.reachedDepth)
      && entry.reachedDepth + entry.remainingDepth === request.maxDepth && entry.stateRef === witness.stateRef
      && (entry === rootEntry ? witness.edge === null : entry.reachedDepth > 0 && edgePaths.has(entry.witnessPathRef)),
    "frontier identity or depth is inconsistent");
    if (entry.status === "pending") {
      requireGraph(expansion === undefined && visit === undefined && boundary === undefined, "pending work is already visited");
      continue;
    }
    requireGraph(expansion?.declarationRef === entry.declarationRef && expansion.reachedDepth === entry.reachedDepth
      && visit?.declarationRef === entry.declarationRef && visit.reachedDepth === entry.reachedDepth
      && visit.witnessPathRef === entry.witnessPathRef, "visited expansion does not match its frontier");
    checkRuntimeRefs(runtime, visit);
    if (entry.remainingDepth === 0) {
      requireGraph(entry.status === "closed" && expansion.status === "closed" && visit.disposition === "depth_boundary"
        && visit.receiptRef === null && visit.stateRef === witness.stateRef && expansion.callSiteRelationRefs.length === 0
        && expansion.receiptRefs.length === 0 && boundary?.witnessPathRef === entry.witnessPathRef
        && boundary.reachedDepth === request.maxDepth && boundary.maxDepth === request.maxDepth
        && boundary.declarationRef === entry.declarationRef && sameRefs(boundary.evidenceRefs, witness.evidenceRefs),
      "depth boundary differs from the observed path");
      continue;
    }
    requireGraph(boundary === undefined && visit.disposition !== "depth_boundary", "misplaced depth boundary");
    if (entry.status === "active") {
      requireGraph(activeExpansion === null && expansion.status === "in_progress", "multiple or invalid active expansions");
      activeExpansion = entry.entryRef;
    } else {
      requireGraph(expansion.status === "closed" || expansion.status === "failed", "closed frontier has open work");
    }
    const [sourceRef, ...decisions] = expansion.receiptRefs;
    if (sourceRef === undefined) {
      requireGraph(expansion.status === "in_progress" && expansion.callSiteRelationRefs.length === 0
        && visit.receiptRef === null && visit.stateRef === entry.stateRef, "unobserved expansion contains call sites");
      continue;
    }
    const source = runtime.receipts.get(sourceRef);
    requireGraph(source?.kind === "source" && source.declarationRef === entry.declarationRef
      && runtime.states.has(source.stateRef)
      && sameRefs(expansion.callSiteRelationRefs, source.sites.map(site => site.callSiteRelationRef))
      && (visit.receiptRef === null ? visit.stateRef === entry.stateRef
        && (request.entryCallSiteRef === undefined || source.expansionRef !== entryBody?.entryRef)
        && (visited.get(source.expansionRef)?.reachedDepth ?? entry.reachedDepth) < entry.reachedDepth
        : visit.receiptRef === sourceRef && visit.stateRef === source.stateRef && source.expansionRef === entry.entryRef),
    "expansion does not match its source observation");
    if (entry.status === "closed" && source.liveDispatch !== undefined) {
      requireGraph(freshness.get(source.expansionRef) === true, "closed expansion lacks committed body freshness");
    }
    const terminalReceipts = source.sites.flatMap(observed => {
      const site = sites.get(observed.callSiteRelationRef);
      requireGraph(site !== undefined
        && sameRefs(site.pendingRelationRefs, observed.candidates.map(item => item.pendingRelationRef))
        && observed.candidates.every(item => relations.get(item.pendingRelationRef)?.bindingCandidateRef === item.bindingCandidateRef),
      "call site candidates differ from the source observation");
      requireGraph(entry.status !== "closed" || site.status !== "open", "closed expansion has a pending relation");
      return site.terminalRelationRefs.map(ref => relations.get(ref)?.receiptRef ?? "");
    });
    requireGraph(sameRefs(decisions, terminalReceipts), "expansion receipts do not match its settled relations");
  }
  requireGraph(expansions.size === visited.size && [...expansions.keys()].every(ref => visited.has(ref) && frontier.has(ref))
    && [...boundaries.values()].every(item => item.boundaryRef === `${owner(item.declarationRef, item.reachedDepth)}:depth-boundary`
      && frontier.get(owner(item.declarationRef, item.reachedDepth))?.remainingDepth === 0
      && visited.get(owner(item.declarationRef, item.reachedDepth))?.disposition === "depth_boundary"),
  "orphan visited expansion or boundary");

  const coveredSites = new Set(ledgers.expansions.flatMap(item => item.callSiteRelationRefs));
  for (const site of sites.values()) {
    const siteRelations = site.pendingRelationRefs.map(ref => relations.get(ref));
    requireGraph(coveredSites.has(site.callSiteRelationRef) && siteRelations.length > 0
      && new Set(site.pendingRelationRefs).size === siteRelations.length
      && siteRelations.every(item => item?.callSiteRelationRef === site.callSiteRelationRef), "orphan call-site relation");
    const terminal = siteRelations.filter(item => item?.status !== "pending");
    const incomplete = terminal.some(item => item?.status === "coverage" || item?.status === "execution");
    const expectedStatus = terminal.length < siteRelations.length ? "open" : incomplete ? "incomplete" : "closed";
    const expectedGaps = cursor.gaps.filter(gap => gap.ownerRef === site.callSiteRelationRef && gap.pendingRelationRef !== null
      && (stop === null || gap.gapRef !== `${gap.ownerRef}:stop:${stop.reason}`)).map(gap => gap.gapRef);
    requireGraph(site.status === expectedStatus && sameRefs(site.terminalRelationRefs, terminal.map(item => item!.pendingRelationRef))
      && sameRefs(site.gapRefs, expectedGaps), "call-site completion ledger differs from its relations");
  }
  for (const relation of relations.values()) {
    requireGraph(sites.get(relation.callSiteRelationRef)?.pendingRelationRefs.includes(relation.pendingRelationRef),
      "orphan relation");
    checkRuntimeRefs(runtime, relation);
    const history = decisionsByRelation.get(relation.pendingRelationRef) ?? [];
    const latest = history.at(-1);
    const receipt = latest?.receipt;
    const evidenceRefs = [...new Set(history.flatMap(item => item.receipt.evidenceRefs))];
    requireGraph(relation.receiptRef === (latest?.ref ?? null) && sameRefs(evidenceRefs, relation.evidenceRefs)
      && (receipt === undefined ? relation.status === "pending"
        : receipt.kind === "observe" || receipt.kind === "advance"
          ? relation.status === "pending" && active?.pendingRelationRef === relation.pendingRelationRef
          : receipt.kind === relation.status),
    "relation verdict and evidence differ from its decision receipt history");
    requireGraph((relation.status === "true") === (relation.confirmedEdgeRef !== null)
      && relation.unknownReason === (receipt?.kind === "unknown" ? receipt.reason : null)
      && (!(relation.status === "true" || relation.status === "false") || evidenceRefs.length > 0),
    "relation verdict is inconsistent");
    if (receipt?.kind === "unknown" || receipt?.kind === "coverage" || receipt?.kind === "execution") {
      const expansionRef = sourceOwners.get(relation.callSiteRelationRef);
      const expansion = expansionRef === undefined ? undefined : expansions.get(expansionRef);
      requireGraph(expansion !== undefined, "unresolved relation has no owning source observation");
      requireGap({
        gapRef: `${relation.pendingRelationRef}:gap`,
        kind: receipt.kind === "execution" ? "execution_failed" : receipt.reason,
        ownerRef: relation.callSiteRelationRef, pendingRelationRef: relation.pendingRelationRef,
        declarationRef: expansion.declarationRef, reachedDepth: expansion.reachedDepth, stateRef: receipt.stateRef,
        evidenceRefs, receiptRef: relation.receiptRef, errorRef: receipt.kind === "execution" ? receipt.errorRef : null,
        terminal: receipt.kind !== "coverage",
      }, "unresolved relation lacks its original gap");
    }
  }
  for (const edge of edgePaths.values()) {
    const relation = confirmed.get(edge.confirmedEdgeRef);
    const parent = frontier.get(owner(edge.parentDeclarationRef, edge.reachedDepth - 1));
    const child = frontier.get(owner(edge.calleeDeclarationRef, edge.reachedDepth));
    const witness = checkWitness(runtime, edge.witnessPathRef, edge.calleeDeclarationRef, edge.reachedDepth);
    checkRuntimeRefs(runtime, edge);
    requireGraph(parent !== undefined && child !== undefined && edge.reachedDepth > 0
      && edge.edgeOccurrenceRef === `${edge.confirmedEdgeRef}:depth:${edge.reachedDepth}`
      && witness.stateRef === edge.stateRef && sameRefs(witness.evidenceRefs, edge.evidenceRefs)
      && witness.edge?.confirmedEdgeRef === edge.confirmedEdgeRef && witness.edge.parentWitnessPathRef === parent.witnessPathRef
      && witness.edge.receiptRef === edge.receiptRef && witness.edge.callSiteRelationRef === relation?.callSiteRelationRef
      && relation.receiptRef === edge.receiptRef && edge.evidenceRefs.every(ref => relation.evidenceRefs.includes(ref))
      && expansions.get(parent.entryRef)?.callSiteRelationRefs.includes(relation.callSiteRelationRef)
      && runtime.receipts.get(edge.receiptRef)?.stateRef === edge.stateRef,
    "edge occurrence differs from its confirmed receipt or path witness");
  }
  const witnessedEdges = new Set(ledgers.edgeOccurrences.map(edge => edge.confirmedEdgeRef));
  requireGraph([...confirmed.keys()].every(ref => witnessedEdges.has(ref)), "confirmed relation has no path witness");
  for (const expansion of expansions.values()) {
    for (const siteRef of expansion.callSiteRelationRefs) {
      for (const relationRef of sites.get(siteRef)!.terminalRelationRefs) {
        const relation = relations.get(relationRef)!;
        if (relation.confirmedEdgeRef !== null) {
          requireGraph(occurrences.has(`${relation.confirmedEdgeRef}:depth:${expansion.reachedDepth + 1}`),
            "confirmed relation lacks its reached-depth occurrence");
        }
        const originalGap = gaps.get(`${relationRef}:gap`);
        if (originalGap !== undefined && expansion.reachedDepth !== originalGap.reachedDepth) {
          requireGap({
            ...originalGap, gapRef: `${expansion.expansionRef}:${originalGap.gapRef}`,
            ownerRef: expansion.expansionRef, reachedDepth: expansion.reachedDepth,
          }, "reused expansion lost its unresolved relation");
        }
      }
    }
  }

  for (const gap of gaps.values()) {
    checkRuntimeRefs(runtime, gap);
    requireGraph((gap.reachedDepth === null || gap.reachedDepth <= request.maxDepth)
      && (gap.ownerRef === cursor.requestRef || sites.has(gap.ownerRef) || frontier.has(gap.ownerRef)
        || ledgers.scope.some(item => item.cursorRef === gap.ownerRef))
      && (gap.pendingRelationRef === null || relations.has(gap.pendingRelationRef))
      && (gap.kind !== "execution_failed" || gap.errorRef !== null),
    "gap does not reference its owning work");
  }
  if (active !== null) {
    const group = runtime.groups.get(active.candidateGroupRef);
    const relation = relations.get(active.pendingRelationRef);
    const expansion = expansions.get(active.expansionRef);
    const receipt = active.decisionReceiptRef === null ? undefined : runtime.receipts.get(active.decisionReceiptRef);
    requireGraph(active.expansionRef === activeExpansion && expansion?.declarationRef === active.declarationRef
      && expansion.reachedDepth === active.reachedDepth && expansion.callSiteRelationRefs.includes(active.callSiteRelationRef)
      && group?.pendingRelationRef === active.pendingRelationRef && group.callSiteRelationRef === active.callSiteRelationRef
      && relation?.callSiteRelationRef === active.callSiteRelationRef && relation.status === "pending"
      && relation.receiptRef === active.decisionReceiptRef
      && (active.decisionReceiptRef === null ? !successorGroups.has(active.candidateGroupRef)
        : (receipt !== undefined && "candidateGroupRef" in receipt && (receipt.kind === "observe" || receipt.kind === "advance")
          && (runtime.stateGroups?.has(receipt.stateRef)
            ? groupFollowsReceipt(runtime, active.candidateGroupRef, group, active.decisionReceiptRef, receipt)
            : receipt.candidateGroupRef === active.candidateGroupRef))),
    "active candidate group does not belong to the pending relation");
  }
  const remaining = runtime.remainingRequirements.filter(item => item.frameId === root.rootFrameId)
    .map(item => item.conditionId);
  let remainingCondition: string[] = [];
  if (active !== null) {
    const conditionId = runtime.stages === undefined ? active.pendingRelationRef
      : callGraphStepCondition(active.pendingRelationRef, active.candidateGroupRef);
    const stage = runtime.stages?.get(conditionId);
    requireGraph(runtime.stages === undefined || (stage?.pendingRelationRef === active.pendingRelationRef
      && stage.candidateGroupRef === active.candidateGroupRef && runtime.states.has(stage.stateRef)), "remaining stage differs from the active candidate group");
    remainingCondition = committed?.conditionSettled === true ? [] : [conditionId];
  } else if (remaining.length === 1) {
    const ref = remaining[0]!;
    const body = runtime.bodyStages?.get(ref);
    if (body !== undefined) {
      const entry = frontier.get(body.expansionRef);
      const ready = body.purpose === "expand" ? pendingExpansion?.entryRef === body.expansionRef
        : activeExpansion === body.expansionRef && visited.get(body.expansionRef)?.receiptRef != null
          && nextCallGraphRelation({ ...cursor, stop: null }) === null;
      requireGraph(ready && entry?.witnessPathRef === body.witnessPathRef && entry.remainingDepth > 0
        && ref === callGraphBodyCondition(entry.entryRef, body.purpose),
      "remaining body read differs from the frontier witness");
      remainingCondition = [ref];
    } else if (ref === runtime.completionStageRef && ref === callGraphCompletionCondition(cursor.requestRef)
      && request.outcome === "all") {
      const priorGaps = cursor.gaps.filter(gap => gap.gapRef !== `${cursor.requestRef}:stop:${stop?.reason}`);
      if (callGraphCoverage({ ...cursor, stop: null, gaps: priorGaps }).status === "complete") remainingCondition = [ref];
    }
  }
  requireGraph(sameRefs(remaining, remainingCondition), "remaining requirements mismatch");
  requireGraph(runtime.stopReason === (stop === null ? "step_boundary" : stopReasons[stop.reason])
    && isDeepStrictEqual(stop, runtime.stop), "runtime stop reason or source mismatch");
  if (stop !== null) {
    checkRuntimeRefs(runtime, stop);
    const open = { ...cursor, stop: null };
    const stopped = stopCallGraph({ ...open, coverage: callGraphCoverage(open) }, stop);
    for (const gap of stopped.gaps.slice(cursor.gaps.length)) requireGap(gap, "stopped work lacks its runtime gap");
  }
  requireGraph(matchedGaps.size === gaps.size, "unreferenced gap");
  const expected = callGraphCoverage(cursor);
  const coverage = cursor.coverage;
  requireGraph(expected.status === coverage.status && expected.frontierClosed === coverage.frontierClosed
    && expected.scopeClosed === coverage.scopeClosed && expected.activeGroup === coverage.activeGroup
    && expected.truncatedCount === coverage.truncatedCount && expected.failedCount === coverage.failedCount
    && sameRefs(expected.openGapRefs, coverage.openGapRefs), "coverage differs from the saved ledgers");
  return cursor;
}
