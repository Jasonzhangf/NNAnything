// TS/JS unified relation decision adapter.
//
// This module is a thin consumer of `runRecursiveGoal`. It builds the student
// StepContext from an observation-only episode, scores the relation judge
// candidates once with the existing unified forward path, and lets the existing
// recursive-goal controller own execution, effects, root evaluation, budgets,
// continuation, and reporting. It creates no second engine, runner, loop, or
// ledger.

import type {
  AdapterDiagnostic,
  AtomicInput,
  AtomicReceipt,
  DerivationInput,
  EvidenceRecord,
  EvaluationInput,
  EvaluationReceipt,
  FactSnapshot,
  ProgressReceipt,
  RecursiveGoalAdapter,
  RecursiveGoalComparators,
  RecursiveGoalDependencies,
  RecursiveGoalRequestEnvelope,
  RecursiveGoalResponse,
  RootEvaluation,
  Selection,
  SelectionInput,
  SupportsInput,
  ValidatedRequest,
} from "../workflow/recursive-goal/contracts.js";
import { readAtomicReceipt } from "../workflow/recursive-goal/contracts.js";
import { runRecursiveGoal } from "../workflow/recursive-goal/module.js";
import { realpathSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";
import type {
  BindingEdge,
  Candidate,
  CurrentRelationProjection,
  DeclarationIdentity,
  EncoderResult,
  Observed,
  PreviousExecutionProjection,
  StepContext,
} from "../training/unified-encoder.js";
import { encodeUnifiedCandidateGroup, UNIFIED_ENCODER_VERSION } from "../training/unified-encoder.js";
import { forwardUnifiedScore } from "../training/unified-forward.js";
import type { UnifiedTensors } from "../training/unified-forward.js";
import { VALUE_FLOW_EXPERIMENT_ID } from "../training/value-flow-relationship-adapter.js";
import { VALUE_FLOW_BRANCH_EXPERIMENT_ID, VALUE_FLOW_MIRRORED_EXPERIMENT_ID, VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID } from "../training/value-flow-branch-encoder.js";
import {
  MODEL_INCOMPATIBLE,
  SYMBOL_SELECTOR_MODEL_ID,
  UnifiedModelPackageError,
  loadUnifiedModelPackageFromFile,
  type UnifiedModelPackage,
  type UnifiedModelPackageBinding,
} from "../training/unified-model-package.js";
import {
  relationStepContext,
  type TsJsLexicalProducerSourceBinding,
  type RelationStepEpisode,
  type TsJsProducerSourceBinding,
  type TsJsConstantComputedPropertyProducerSourceBinding,
  type TsJsStaticProducerSourceBinding,
  type TsJsTargetMismatchProducerSourceBinding,
  type TsJsUnifiedObserveProjection,
} from "../training/unified-step-context-builder.js";
import type {
  TsJsConstantComputedPropertyObservation,
  TsJsStaticSelectedSelectorObservation,
  TsJsTargetMismatchObservation,
  TsJsSymbolTableRequest,
  TsJsSymbolTableResult,
} from "../filters/tsjs-symbol-table-policy.js";
import { canonicalRepoFileFromModuleRef } from "../filters/tsjs-symbol-table-policy.js";
import {
  deriveTsJsObservedCompletionRequirements,
  deriveTsJsStaticRelationCompletionItem,
  deriveTsJsStaticSelectedCompletionRequirements,
  deriveTsJsTargetMismatchCompletionRequirements,
  isTsJsCallableIdentityExact,
  matchingTsJsStaticCallableMembers,
  moduleFileFromRef,
  projectTsJsConstantComputedPropertyStepwiseRequest,
  selectTsJsObservationForCallSite,
  successfulProducerFiles,
} from "../training/unified-student-converter.js";
import {
  loadFeatureThresholdsFromFile,
  loadMissingModeTableFromFile,
} from "../training/unified-thresholds.js";
import { collectBindingNames, resolveLexicalModuleSpecifier, runTsJsSymbolTable } from "./cli/tsjs-symbol-table-adapter.js";

const EVALUATOR_ID = "tsjs.unified.relation.root" as const;
const SELECTOR_ID = "tsjs.unified.relation.selector" as const;
const SKILL_ID = "skill:relation.judge" as const;
const SKILL_VERSION = "relation.judge.v1" as const;
const RELATION_READ_SKILL_ID = "skill:relation.read" as const;
const RELATION_OBSERVE_SKILL_ID = "skill:relation.observe" as const;
const RELATION_CONTROL_SKILL_ID = "skill:relation.control" as const;
const RECEIPT_TAG = "tsjs.unified.decision.v1" as const;

interface DecisionGoal {
  readonly kind: "verify";
  readonly targetRef: string;
  readonly contextId: string;
  readonly relation: RelationTargetCondition;
}

interface RelationTargetCondition {
  readonly relationRef: string;
  readonly declarationRef: string | null;
  readonly moduleRef: string | null;
  readonly name: string | null;
  readonly kind: string | null;
  readonly edges: readonly RelationEdgeCondition[];
}

interface RelationEdgeCondition {
  readonly edgeRef: string;
  readonly edgeKind: BindingEdge["edgeKind"];
  readonly sourceName: string;
  readonly targetName: string;
  readonly sourceModuleRef: string | null;
  readonly moduleSpecifierRaw: string | null;
  readonly expectedFacts: readonly string[];
  readonly expectedBinding: RelationBindingIdentity;
}

interface RelationBindingIdentity {
  readonly edgeKind: BindingEdge["edgeKind"];
  readonly containingModuleRef: string | null;
  readonly sourceModuleRef: string | null;
  readonly sourceName: string;
  readonly localName: string | null;
  readonly exportedAlias: string | null;
  readonly moduleSpecifierRaw: string | null;
  readonly sourceTargetRef: string | null;
}

export type TsJsModuleFactKind =
  | "declaration"
  | "export"
  | "import"
  | "re_export";

/**
 * A typed fact parsed from one module. It preserves the statement's module
 * location and the complete binding tuple instead of an unpaired name string.
 */
export interface TsJsModuleFact {
  readonly kind: TsJsModuleFactKind;
  readonly moduleRef: string;
  readonly name: string | null;
  readonly sourceName: string | null;
  readonly localName: string | null;
  readonly exportedAlias: string | null;
  readonly moduleSpecifierRaw: string | null;
  readonly resolvedModuleRef: string | null;
  readonly sourceTargetRef: string | null;
  readonly legacyFacts: readonly string[];
}

interface DecisionBindings {
  readonly packageRef: string;
  readonly modelId: string;
  readonly modelVersion: string;
  readonly contextId: string;
  readonly grantedEffects: readonly string[];
}

export interface TsJsUnifiedCandidateChoice {
  readonly candidateRef: string;
  readonly skillRef: string;
  readonly optionSemantics: string;
  readonly targetRef: string | null;
  readonly score: number;
}

export type TsJsUnifiedTerminalJudgement =
  | "judge=true"
  | "judge=false"
  | "judge=unknown"
  | "none";

export interface TsJsUnifiedExecutionReceipt {
  readonly receiptId: string;
  readonly action:
    | "submit_terminal_judgement"
    | "submit_read"
    | "submit_observe"
    | "submit_control";
  readonly actionRef: string;
  readonly candidateRef: string;
  readonly terminalJudgement: TsJsUnifiedTerminalJudgement;
  readonly postStateRef: string;
  readonly outcome: "success" | "failed";
  readonly evidenceRefs: readonly string[];
  /**
   * Real failure report for a failed advance/observe read. Present only when
   * `outcome` is `"failed"`; it carries the actual reader error, never a
   * synthetic success.
   */
  readonly failure?: Readonly<{
    readonly code: string;
    readonly message: string;
    readonly nativeCode: string | null;
  }> | null;
}

export interface TsJsUnifiedObservedPostState {
  readonly stateRef: string;
  readonly postStateRef: string;
  readonly candidateRef: string;
  readonly terminalJudgement: TsJsUnifiedTerminalJudgement;
  readonly observedFacts: readonly string[];
  readonly candidateGroupRef: string;
  readonly cursorClosed: boolean;
}

/**
 * B.6 minimal admitted initial-evidence payload union.
 *
 * Only the two observed-observation kinds are admitted. A declaration-audit
 * ref, a gold label, a model score, or a synthesized identifier is not a kind.
 * The records are built from the admitted row's own enclosing fields and are
 * bound to the adapter's real `initialStateValue.stateRef`, never to a derived
 * string.
 */
export type TsJsInitialEvidencePayload =
  | {
      readonly kind: "source_read_receipt";
      readonly receiptId: string;
      readonly actionRef: string;
      readonly origin: "source_observation";
      readonly outcome: "success";
      readonly targetRef: string;
      readonly fromStepId: string | null;
      readonly pendingRelationRef: string;
      readonly resultRefs: readonly string[];
      readonly evidenceRefs: readonly string[];
      readonly textLength?: number;
      readonly lineCount?: number;
      readonly requestRef?: string;
      readonly stepId?: string;
      readonly callSiteRef?: string;
      readonly requestedDeclarationRef?: string;
      readonly requestedModuleRef?: string;
      readonly modules?: readonly {
        readonly file: string;
        readonly textLength: number;
        readonly lineCount: number;
      }[];
    }
  | {
      readonly kind: "import_binding_observation";
      readonly edgeRef: string;
      readonly edgeKind: string;
      readonly fromNodeRef: string | null;
      readonly sourceName: string;
      readonly targetName: string;
      readonly sourceModuleRef: string;
      readonly targetModuleRef: string;
      readonly moduleSpecifierRaw: string | null;
      readonly evidenceRefs: readonly string[];
    }
  | {
      readonly kind: "declaration_identity_observation";
      readonly declarationRef: string;
      readonly moduleRef: string | null;
      readonly name: string;
      readonly role: DeclarationIdentity["role"];
      readonly declarationKind: string;
      readonly evidenceRefs: readonly string[];
    };

export type TsJsInitialEvidenceRecord = EvidenceRecord<TsJsInitialEvidencePayload>;

export interface TsJsObservedLocalFact {
  readonly factRef: string;
  readonly role?:
    | "selector_candidate_table"
    | "runtime_selector_dependency"
    | "static_selected_member";
  readonly state: string;
  readonly value?: string | null;
  readonly evidenceRefs: readonly string[];
}

type AdmittedEpisode = RelationStepEpisode & {
  readonly observedLocalFacts?: readonly TsJsObservedLocalFact[];
};

export type TsJsQueryCompletion =
  | "complete_true"
  | "complete_false"
  | "complete_unknown"
  | "returned_unresolved"
  | "incomplete";

export type TsJsPredictedJudgement = "true" | "false" | "unknown" | null;

export type TsJsRootGapCode =
  | "POSITIVE_RELATION_NOT_ESTABLISHED"
  | "POSITIVE_RELATION_NOT_DECIDABLE"
  | "NO_POSITIVE_RELATION_ANSWER"
  | "ROOT_EVIDENCE_MISSING"
  | "A2_COMPLETION_WITNESS_NOT_IMPLEMENTED";

export interface TsJsRootGap {
  readonly code: TsJsRootGapCode;
  readonly refs: readonly string[];
}

export type TsJsObservedCompletionGapCode =
  | "producer_branch_ambiguous"
  | "producer_binding_mismatch"
  | "source_not_observed"
  | "target_module_not_reached"
  | "read_record_missing"
  | "read_record_mismatch"
  | "completion_work_missing"
  | "completion_requirements_invalid"
  | "completion_work_omits_required_item"
  | "completion_work_unexpected_item"
  | "completion_work_duplicate_item"
  | "completion_work_unsatisfied"
  | "completion_evidence_invalid"
  | "selector_structure_invalid"
  | "callable_identity_invalid"
  | "requested_target_mapping_invalid"
  | "selector_scope_invalid"
  | "work_state_open"
  | "enumeration_not_closed"
  | "static_completion_witness_unreviewed"
  | "static_selected_relation_not_distinct"
  | "target_mismatch_binding_invalid"
  | "target_mismatch_declaration_invalid"
  | "target_mismatch_edge_invalid";

export interface TsJsObservedCompletionGap {
  readonly code: TsJsObservedCompletionGapCode;
  readonly reason: string;
  readonly evidenceRefs: readonly string[];
  readonly kind?: string;
  readonly subjectRef?: string;
}

export interface TsJsObservedDynamicCompletionAssessment {
  readonly status: "not_applicable" | "supported" | "incomplete";
  readonly producer_backed: boolean;
  readonly evidenceRefs: readonly string[];
  readonly gaps: readonly TsJsObservedCompletionGap[];
  readonly actualDeclarationRef?: string | null;
  readonly relationMatchesRequested?: boolean;
}

export interface TsJsObservedCompletionState {
  readonly stepSequence: readonly string[];
  readonly context: StepContext;
  readonly terminal: boolean;
  readonly terminalKind:
    | "judge"
    | "control_return"
    | "control_defer"
    | "exhausted"
    | "binding_failed"
    | null;
  readonly terminalJudgement: TsJsUnifiedTerminalJudgement;
}

/**
 * D.4 query-completion output. Relation truth (the terminal prediction) and
 * query completion stay separate. `positiveRootSatisfied` is true only for a
 * fully verified positive relation, so a correct negative or justified unknown
 * never flips the binary positive-relation field.
 */
export interface TsJsRootCompletion {
  readonly predictedJudgement: TsJsPredictedJudgement;
  readonly positiveRootSatisfied: boolean;
  readonly positiveRootGaps: readonly TsJsRootGap[];
  readonly queryCompletion: TsJsQueryCompletion;
  readonly evidenceRefs: readonly string[];
}

interface DecisionReceiptPayload {
  readonly stepId?: string;
  readonly candidateChoice: TsJsUnifiedCandidateChoice;
  readonly executionReceipt: TsJsUnifiedExecutionReceipt;
  readonly observedPostState: TsJsUnifiedObservedPostState;
}

interface DecisionState {
  readonly stateRef: string;
  readonly context: StepContext;
  readonly candidateGroupRef: string;
  readonly chosenCandidateRef: string | null;
  readonly executionReceipt: TsJsUnifiedExecutionReceipt | null;
  readonly observedPostState: TsJsUnifiedObservedPostState | null;
}

interface DecisionEvidence {
  readonly evidenceRef: string;
  readonly candidateRef?: string;
  readonly postStateRef?: string;
}

type MultiStepDecisionEvidence = DecisionEvidence | TsJsInitialEvidencePayload;

interface DecisionEffect {
  readonly effect: string;
  readonly source: string;
}

type DecisionAdapter = RecursiveGoalAdapter<
  DecisionGoal,
  DecisionState,
  DecisionBindings,
  DecisionEvidence,
  DecisionEffect,
  DecisionReceiptPayload,
  null
>;

export interface TsJsUnifiedDecisionRequest {
  readonly requestId: string;
  readonly packagePath: string;
  readonly episode: RelationStepEpisode;
  readonly grantedEffects: readonly string[] | ReadonlySet<string>;
  readonly limits?: {
    readonly maxTransitions?: number;
    readonly maxDepth?: number;
    readonly maxDerivedGoals?: number;
  };
}

export interface TsJsUnifiedDecisionResult {
  readonly modelBinding: Readonly<{
    readonly packageRef: string;
    readonly modelId: string;
    readonly version: string;
    readonly route: Readonly<{ readonly domain: string; readonly decisionKind: string }>;
  }>;
  readonly candidateChoice: TsJsUnifiedCandidateChoice | null;
  readonly executionReceipt: TsJsUnifiedExecutionReceipt | null;
  readonly observedPostState: TsJsUnifiedObservedPostState | null;
  readonly rootEvaluation: RootEvaluation;
  readonly recursiveGoal: RecursiveGoalResponse<
    DecisionGoal,
    DecisionState,
    DecisionBindings,
    DecisionEvidence,
    DecisionEffect,
    DecisionReceiptPayload,
    null
  >;
}

function assertRelationPackage(model: UnifiedModelPackage): void {
  const dedicatedToAnotherOperation = [VALUE_FLOW_EXPERIMENT_ID, VALUE_FLOW_BRANCH_EXPERIMENT_ID,
    VALUE_FLOW_MIRRORED_EXPERIMENT_ID, VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID, SYMBOL_SELECTOR_MODEL_ID].includes(model.modelId);
  if (model.route.domain !== "tsjs" || model.route.decisionKind !== "R"
    || model.encoderVersion !== UNIFIED_ENCODER_VERSION || dedicatedToAnotherOperation) {
    throw new UnifiedModelPackageError(
      MODEL_INCOMPATIBLE,
      "tsjs unified decision adapter requires a tsjs/R relation model with the unified encoder",
      { route: model.route, encoderVersion: model.encoderVersion, modelId: model.modelId },
    );
  }
}

function grantedSet(value: readonly string[] | ReadonlySet<string>): ReadonlySet<string> {
  return value instanceof Set ? value : new Set(value);
}

function stateRefFor(stepContext: StepContext): string {
  return stepContext.state.stateRef;
}

function initialState(stepContext: StepContext): DecisionState {
  return {
    stateRef: stateRefFor(stepContext),
    context: stepContext,
    candidateGroupRef: stepContext.candidateGroup.candidateGroupRef,
    chosenCandidateRef: null,
    executionReceipt: null,
    observedPostState: null,
  };
}

function advanceState(state: DecisionState, payload: DecisionReceiptPayload): DecisionState {
  return {
    stateRef: payload.observedPostState.stateRef,
    context: state.context,
    candidateGroupRef: payload.observedPostState.candidateGroupRef,
    chosenCandidateRef: payload.candidateChoice.candidateRef,
    executionReceipt: payload.executionReceipt,
    observedPostState: payload.observedPostState,
  };
}

function chooseCandidate<T extends { readonly candidate: Candidate; readonly score: number }>(
  _context: StepContext,
  scores: readonly T[],
): T {
  const sorted = [...scores].sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    return left.candidate.candidateRef.localeCompare(right.candidate.candidateRef);
  });
  return sorted[0]!;
}

interface ScoredCandidate {
  readonly candidate: Candidate;
  readonly score: number;
  /** The encoded vector the score was computed from, retained to avoid re-encoding. */
  readonly encoded: EncoderResult;
}

function scoredCandidates(
  context: StepContext,
  thresholds: Parameters<typeof encodeUnifiedCandidateGroup>[1],
  tensors: UnifiedTensors,
): readonly ScoredCandidate[] {
  return encodeUnifiedCandidateGroup(context, thresholds).flatMap(result => {
    const candidate = context.candidateGroup.candidates.find(
      item => item.candidateRef === result.candidateRef,
    );
    if (candidate === undefined) return [];
    const score = forwardUnifiedScore(result.vector, tensors);
    if (!Number.isFinite(score)) return [];
    return [{ candidate, score, encoded: result }];
  });
}

function stepSelectionCaptureOf(
  request: { readonly requestId: string; readonly packagePath: string },
  binding: UnifiedModelPackageBinding,
  encoderVersion: string,
  state: MultiStepState,
  scored: readonly ScoredCandidate[],
  chosen: ScoredCandidate,
): TsJsStepSelectionCapture {
  const candidates = scored.map(entry => ({
    candidateRef: entry.candidate.candidateRef,
    goalRef: entry.candidate.goalRef,
    skillRef: entry.candidate.skillRef,
    candidateKind: entry.candidate.candidateKind,
    optionSemantics: entry.candidate.optionSemantics,
    targetRef: entry.candidate.targetRef,
    edgeRef: entry.candidate.edgeRef,
    score: entry.score,
    vector: entry.encoded.vector,
    missingMode: entry.encoded.missingMode,
  }));
  const lastReceipt = state.lastReceipt;
  const priorStepId = state.stepSequence.length === 0
    ? null
    : state.stepSequence[state.stepSequence.length - 1]!;
  return {
    schema: "nnanything.tsjs.step-selection-capture.v1",
    requestId: request.requestId,
    sampleId: state.sampleId,
    stepId: state.context.stepId,
    stateRef: state.stateRef,
    contextId: state.context.contextId,
    context: state.context,
    candidates,
    chosen: {
      candidateRef: chosen.candidate.candidateRef,
      skillRef: chosen.candidate.skillRef,
      score: chosen.score,
    },
    package: {
      packagePath: request.packagePath,
      packageRef: binding.packageRef,
      modelId: binding.modelId,
      version: binding.version,
      route: {
        domain: binding.route.domain,
        decisionKind: binding.route.decisionKind,
      },
      encoderVersion,
      thresholdsPath: binding.resources.thresholdsPath,
      missingModeTablePath: binding.resources.missingModeTablePath,
    },
    priorStep: lastReceipt === null
      ? null
      : {
          stepId: priorStepId,
          actionRef: lastReceipt.actionRef,
          receiptRef: lastReceipt.receiptId,
          postStateRef: lastReceipt.postStateRef,
        },
  };
}

function evidenceFor(state: DecisionState, prefix = "initial:"): readonly {
  readonly id: string;
  readonly stateRef: string;
  readonly payload: DecisionEvidence;
  readonly validity: "valid";
}[] {
  return state.context.state.evidence.map((item, index) => ({
    id: `${prefix}${item.evidenceRef}:${index}`,
    stateRef: state.stateRef,
    payload: {
      evidenceRef: item.evidenceRef,
      ...(state.chosenCandidateRef === null
        ? {}
        : {
            candidateRef: state.chosenCandidateRef,
            postStateRef: state.stateRef,
          }),
    },
    validity: "valid",
  }));
}

interface StructuralRootEvaluation {
  readonly result: "satisfied" | "unsatisfied" | "unknown";
  readonly satisfaction: number | null;
  readonly necessaryConditionsMet: boolean;
  readonly evidenceRefs: readonly string[];
}

function evaluateStructuralRoot(
  state: DecisionState,
  evidence: readonly { readonly id: string; readonly stateRef: string; readonly validity: string }[],
): StructuralRootEvaluation {
  const chosen = state.chosenCandidateRef === null
    ? null
    : state.context.candidateGroup.candidates.find(
        candidate => candidate.candidateRef === state.chosenCandidateRef,
      ) ?? null;
  const currentEvidenceRefs = evidence
    .filter(item => item.stateRef === state.stateRef && item.validity === "valid")
    .map(item => item.id);

  if (
    chosen === null
    || !chosen.optionSemantics.startsWith("judge=")
    || state.executionReceipt === null
    || state.observedPostState === null
    || currentEvidenceRefs.length === 0
  ) {
    return {
      result: "unknown",
      satisfaction: null,
      necessaryConditionsMet: false,
      evidenceRefs: currentEvidenceRefs,
    };
  }

  const terminalJudgement = chosen.optionSemantics as TsJsUnifiedTerminalJudgement;
  const receipt = state.executionReceipt;
  const postState = state.observedPostState;
  const structurallyClosed =
    receipt.candidateRef === chosen.candidateRef
    && receipt.terminalJudgement === terminalJudgement
    && receipt.postStateRef === state.stateRef
    && postState.candidateRef === chosen.candidateRef
    && postState.terminalJudgement === terminalJudgement
    && postState.stateRef === state.stateRef
    && postState.postStateRef === state.stateRef
    && postState.candidateGroupRef === state.candidateGroupRef;

  return structurallyClosed
    ? {
        result: "satisfied",
        satisfaction: 100,
        necessaryConditionsMet: true,
        evidenceRefs: currentEvidenceRefs,
      }
    : {
        result: "unsatisfied",
        satisfaction: 0,
        necessaryConditionsMet: false,
        evidenceRefs: currentEvidenceRefs,
      };
}

function diagnostic(
  code: AdapterDiagnostic["code"],
  stage: AdapterDiagnostic["stage"],
  message: string,
): AdapterDiagnostic {
  return {
    diagnosticId: `${stage}:${code}`,
    code,
    stage,
    sourceCategory: "tsjs_unified_recursive",
    message,
    nativeCode: null,
    refs: [],
  };
}

function readDecisionState(value: unknown): DecisionState {
  return value as DecisionState;
}

function readEvidence(value: unknown): DecisionEvidence {
  return value as DecisionEvidence;
}

function readMultiStepEvidence(value: unknown): MultiStepDecisionEvidence {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("multi-step evidence payload must be an object");
  }
  const payload = value as Record<string, unknown>;
  if (typeof payload.evidenceRef === "string") {
    return value as DecisionEvidence;
  }
  if (
    payload.kind === "source_read_receipt"
    || payload.kind === "import_binding_observation"
    || payload.kind === "declaration_identity_observation"
  ) {
    return value as TsJsInitialEvidencePayload;
  }
  throw new TypeError("multi-step evidence payload has an unsupported kind");
}

function readEffect(value: unknown): DecisionEffect {
  return value as DecisionEffect;
}

function readReceiptPayload(value: unknown): DecisionReceiptPayload {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("decision receipt payload must be an object");
  }
  const payload = value as Record<string, unknown>;
  if (
    typeof payload.candidateChoice !== "object" ||
    payload.candidateChoice === null ||
    typeof payload.executionReceipt !== "object" ||
    payload.executionReceipt === null ||
    typeof payload.observedPostState !== "object" ||
    payload.observedPostState === null
  ) {
    throw new TypeError("decision receipt payload must contain choice, receipt, and post-state");
  }
  return value as DecisionReceiptPayload;
}

function jsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function comparators(): RecursiveGoalComparators<
  DecisionGoal,
  DecisionBindings,
  DecisionState,
  DecisionEvidence
> {
  return {
    sameGoal: (left, right) => jsonEqual(left, right),
    sameBindings: (left, right) => jsonEqual(left, right),
    sameFacts: (
      left: FactSnapshot<DecisionState, DecisionEvidence>,
      right: FactSnapshot<DecisionState, DecisionEvidence>,
    ) => jsonEqual(
      {
        facts: left.state.context.state.facts,
        evidence: left.state.context.state.evidence,
        conditions: left.conditions.map(condition => condition.fact),
      },
      {
        facts: right.state.context.state.facts,
        evidence: right.state.context.state.evidence,
        conditions: right.conditions.map(condition => condition.fact),
      },
    ),
  };
}

export async function runTsJsUnifiedDecision(
  request: TsJsUnifiedDecisionRequest,
): Promise<TsJsUnifiedDecisionResult> {
  const grantedEffects = grantedSet(request.grantedEffects);
  if (!grantedEffects.has("read_only")) {
    throw new TypeError("tsjs unified decision requires the read_only effect");
  }

  const loaded = await loadUnifiedModelPackageFromFile(request.packagePath);
  assertRelationPackage(loaded.package);
  const binding = loaded.bind();
  const thresholds = await loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath);
  await loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath);

  const stepContext = relationStepContext(request.episode);
  const state = initialState(stepContext);
  const relationCondition = relationTargetCondition(request.episode);
  const rootGoal: DecisionGoal = {
    kind: "verify",
    targetRef: relationTargetRef(relationCondition),
    contextId: stepContext.contextId,
    relation: relationCondition,
  };
  const rootBindings: DecisionBindings = {
    packageRef: binding.packageRef,
    modelId: binding.modelId,
    modelVersion: binding.version,
    contextId: stepContext.contextId,
    grantedEffects: [...grantedEffects],
  };

  const skills = [
    {
      id: SKILL_ID,
      version: SKILL_VERSION,
      mode: "atomic",
      capability: "relation.judge",
      evaluatorId: EVALUATOR_ID,
      requiredEffects: ["read_only"],
      allowedEffects: ["read_only"],
      retry: "never",
      effectClass: "read_only",
    },
    {
      id: RELATION_READ_SKILL_ID,
      version: "relation.read.v1",
      mode: "atomic",
      capability: "relation.read",
      evaluatorId: EVALUATOR_ID,
      requiredEffects: ["read_only"],
      allowedEffects: ["read_only"],
      retry: "never",
      effectClass: "read_only",
    },
    {
      id: RELATION_OBSERVE_SKILL_ID,
      version: "relation.observe.v1",
      mode: "atomic",
      capability: "relation.observe",
      evaluatorId: EVALUATOR_ID,
      requiredEffects: ["read_only"],
      allowedEffects: ["read_only"],
      retry: "never",
      effectClass: "read_only",
    },
    {
      id: RELATION_CONTROL_SKILL_ID,
      version: "relation.control.v1",
      mode: "atomic",
      capability: "relation.control",
      evaluatorId: EVALUATOR_ID,
      requiredEffects: ["read_only"],
      allowedEffects: ["read_only"],
      retry: "never",
      effectClass: "read_only",
    },
  ] as const;
  const evaluators = [{
    id: EVALUATOR_ID,
    goalType: "verify",
    thresholdContract: "0..100",
    allowsPartialSatisfaction: false,
  }] as const;
  const selectors = [{
    id: SELECTOR_ID,
    skillIds: [SKILL_ID],
  }] as const;

  const adapter: DecisionAdapter = {
    validateRequest: async (envelope: RecursiveGoalRequestEnvelope): Promise<
      ValidatedRequest<DecisionGoal, DecisionState, DecisionBindings, DecisionEvidence, DecisionEffect, DecisionReceiptPayload, null>
    > => ({
      requestId: envelope.requestId,
      rootGoal,
      satisfactionThreshold: 100,
      rootBindings,
      state,
      rootEvaluatorId: EVALUATOR_ID,
      rootSelectorId: SELECTOR_ID,
      ...(envelope.limits !== undefined ? { limits: envelope.limits } : {}),
      initialObservation: {
        stateId: state.stateRef,
        evidence: evidenceFor(state),
      },
      continuation: null,
    }),
    supports: (input: SupportsInput<DecisionGoal, DecisionBindings>) =>
      input.goal.kind === "verify" && input.skill.id === SKILL_ID,
    evaluate: async (input: EvaluationInput<DecisionGoal, DecisionState, DecisionBindings, DecisionEvidence>): Promise<EvaluationReceipt> => ({
      evaluatorId: EVALUATOR_ID,
      ...evaluateStructuralRoot(input.state, input.evidence),
    }),
    select: async (input: SelectionInput<DecisionGoal, DecisionState, DecisionBindings, DecisionEvidence>): Promise<Selection> => {
      const hasSkill = input.candidates.some(skill => skill.id === SKILL_ID);
      if (hasSkill) {
        return { kind: "selected", skillId: SKILL_ID };
      }
      return { kind: "no_capability", searchedSkillIds: input.candidates.map(skill => skill.id) };
    },
    derive: async (input: DerivationInput<DecisionGoal, DecisionState, DecisionBindings, DecisionEvidence, null>) => ({
      conditions: [],
      nextCursor: null,
      expansion: "closed",
    }),
    executeAtomic: async (input: AtomicInput<DecisionGoal, DecisionState, DecisionBindings, DecisionEvidence>) => {
      if (!grantedEffects.has("read_only")) {
        return {
          runId: `${request.requestId}:rejected`,
          executorInvoked: false,
          outcome: "rejected",
          sourceResult: null,
          newState: null,
          evidence: [],
          executionErrors: [],
          verificationErrors: [diagnostic("effect_denied", "effect", "read_only effect was not granted")],
          effect: { knowledge: "none", confirmedEffects: [], receiptRef: null },
        };
      }

      const encoded = encodeUnifiedCandidateGroup(input.state.context, thresholds);
      const scores = encoded.flatMap(result => {
        const candidate = input.state.context.candidateGroup.candidates.find(item => item.candidateRef === result.candidateRef);
        if (candidate === undefined || !candidate.optionSemantics.startsWith("judge=")) return [];
        const score = forwardUnifiedScore(result.vector, binding.tensors);
        if (!Number.isFinite(score)) return [];
        return [{ candidate, score }];
      });
      if (scores.length === 0) {
        return {
          runId: `${request.requestId}:failed`,
          executorInvoked: true,
          outcome: "failed",
          sourceResult: null,
          newState: null,
          evidence: [],
          executionErrors: [diagnostic("execution_failed", "execution", "no finite judge candidates")],
          verificationErrors: [],
          effect: { knowledge: "none", confirmedEffects: [], receiptRef: null },
        };
      }
      const chosen = chooseCandidate(input.state.context, scores);
      const candidateChoice: TsJsUnifiedCandidateChoice = {
        candidateRef: chosen.candidate.candidateRef,
        skillRef: SKILL_ID,
        optionSemantics: chosen.candidate.optionSemantics,
        targetRef: chosen.candidate.targetRef,
        score: chosen.score,
      };
      const executionReceipt: TsJsUnifiedExecutionReceipt = {
        receiptId: `${request.requestId}:${chosen.candidate.candidateRef}`,
        action: "submit_terminal_judgement",
        actionRef: chosen.candidate.candidateRef,
        candidateRef: chosen.candidate.candidateRef,
        terminalJudgement: chosen.candidate.optionSemantics as TsJsUnifiedTerminalJudgement,
        postStateRef: `${input.state.stateRef}:post:1`,
        outcome: "success",
        evidenceRefs: chosen.candidate.evidenceRefs,
      };
      const observedPostState: TsJsUnifiedObservedPostState = {
        stateRef: `${input.state.stateRef}:post:1`,
        postStateRef: `${input.state.stateRef}:post:1`,
        candidateRef: chosen.candidate.candidateRef,
        terminalJudgement: chosen.candidate.optionSemantics as TsJsUnifiedTerminalJudgement,
        observedFacts: input.state.context.state.facts.map(fact => fact.factRef),
        candidateGroupRef: input.state.candidateGroupRef,
        cursorClosed: input.state.context.localCandidateCursor?.state === "closed",
      };
      const payload: DecisionReceiptPayload = {
        candidateChoice,
        executionReceipt,
        observedPostState,
      };
      const nextState = advanceState(input.state, payload);
      return {
        runId: `${request.requestId}:run`,
        executorInvoked: true,
        outcome: "succeeded",
        sourceResult: { tag: RECEIPT_TAG, value: payload },
        newState: { id: observedPostState.stateRef, value: nextState },
        evidence: evidenceFor(nextState, "post:"),
        executionErrors: [],
        verificationErrors: [],
        effect: {
          knowledge: "known",
          confirmedEffects: [{ effect: "read_only", source: "tsjs-unified-recursive" }],
          receiptRef: executionReceipt.receiptId,
        },
      };
    },
    validateAtomicReceipt: (raw: unknown): AtomicReceipt<
      DecisionState,
      DecisionEvidence,
      DecisionEffect,
      DecisionReceiptPayload
    > => readAtomicReceipt(raw, {
      state: readDecisionState,
      evidencePayload: readEvidence,
      effectFact: readEffect,
      receiptPayload: readReceiptPayload,
    }),
    measureProgress: (input: {
      readonly goal: DecisionGoal;
      readonly before: DecisionState;
      readonly after: DecisionState;
      readonly previousEvaluation: EvaluationReceipt;
      readonly currentEvaluation: EvaluationReceipt;
    }): ProgressReceipt => {
      const improved = input.before.chosenCandidateRef === null && input.after.chosenCandidateRef !== null;
      return { improved, reason: improved ? "facts_improved" : "none", comparable: true };
    },
  };

  const dependencies: RecursiveGoalDependencies<
    DecisionGoal,
    DecisionState,
    DecisionBindings,
    DecisionEvidence,
    DecisionEffect,
    DecisionReceiptPayload,
    null
  > = {
    adapter,
    enabledSkills: [...skills],
    enabledEvaluators: [...evaluators],
    selectors: [...selectors],
    comparators: comparators(),
    grantedEffects,
  };

  const envelope: RecursiveGoalRequestEnvelope = {
    schema: "nnanything.recursive-goal.request.v1",
    requestId: request.requestId,
    rootGoal,
    satisfactionThreshold: 100,
    rootBindings,
    state,
    rootEvaluatorId: EVALUATOR_ID,
    rootSelectorId: SELECTOR_ID,
    ...(request.limits === undefined ? {} : { limits: request.limits }),
    initialObservation: {
      stateId: state.stateRef,
      evidence: evidenceFor(state),
    },
  };

  const recursiveGoal = await runRecursiveGoal(envelope, dependencies);
  if (recursiveGoal.kind !== "run_result") {
    return {
      modelBinding: {
        packageRef: binding.packageRef,
        modelId: binding.modelId,
        version: binding.version,
        route: binding.route,
      },
      candidateChoice: null,
      executionReceipt: null,
      observedPostState: null,
      rootEvaluation: {
        state: "not_evaluated",
        reason: "binding_error",
        blockedByErrorId: null,
      },
      recursiveGoal,
    };
  }

  const atomic = recursiveGoal.report.atomicResults[0];
  const source = atomic?.sourceResult ?? null;
  const payload = source !== null && "tag" in source && source.tag === RECEIPT_TAG
    ? source.value
    : null;
  const report = recursiveGoal.report;
  const rootEvaluation: RootEvaluation = report.rootEvaluation;

  return {
    modelBinding: {
      packageRef: binding.packageRef,
      modelId: binding.modelId,
      version: binding.version,
      route: binding.route,
    },
    candidateChoice: payload?.candidateChoice ?? null,
    executionReceipt: payload?.executionReceipt ?? null,
    observedPostState: payload?.observedPostState ?? null,
    rootEvaluation,
    recursiveGoal,
  };
}

const MULTI_STEP_ROOT_EVALUATOR_ID = "tsjs.unified.multistep.root.evaluator";
const MULTI_STEP_ROOT_SELECTOR_ID = "tsjs.unified.multistep.root.selector";
const MULTI_STEP_RELATION_JUDGE_SKILL_ID = "skill:relation.judge";
const MULTI_STEP_RELATION_READ_SKILL_ID = "skill:relation.read";
const MULTI_STEP_RELATION_OBSERVE_SKILL_ID = "skill:relation.observe";
const MULTI_STEP_RELATION_CONTROL_SKILL_ID = "skill:relation.control";
const MULTI_STEP_EXECUTOR_MISSING = "EXECUTOR_MISSING" as const;

export interface TsJsComputedObserveReadSet {
  readonly repoRoot: string;
  readonly callerFile: string;
  readonly language: "typescript" | "javascript";
  readonly files: readonly string[];
  readonly grantedEffects: readonly ["read_only"];
}

export type TsJsUnifiedObserveBridge = (input: {
  readonly requestId: string;
  readonly sampleId: string;
  readonly executedStepId: string;
  readonly previousExecutionStepId: string | null;
  readonly candidateRef: string;
  readonly callSiteRef: string;
  readonly pendingRelationRef: string;
  readonly requestedDeclaration: DeclarationIdentity;
  readonly producerRequest: TsJsSymbolTableRequest;
  readonly producerResult: TsJsSymbolTableResult;
  readonly observation: TsJsConstantComputedPropertyObservation;
}) => Promise<
  | Readonly<{
      kind: "admitted";
      projection: TsJsUnifiedObserveProjection;
      admittedEvidence: readonly TsJsInitialEvidenceRecord[];
    }>
  | Readonly<{ kind: "rejected"; reasons: readonly string[] }>
>;

export type TsJsUnifiedObserveExecutionRequest =
  | Readonly<{
      kind: "legacy_observe";
      targetRef: string;
    }>
  | Readonly<{
      kind: "call_site";
      targetRef: string;
    }>
  | Readonly<{
      kind: "constant_computed_property_v1";
      sampleId: string;
      targetRef: string;
      previousExecutionStepId: string | null;
      requestedDeclaration: DeclarationIdentity;
      readSet: TsJsComputedObserveReadSet;
      bridge: TsJsUnifiedObserveBridge;
    }>;

export interface TsJsUnifiedStepReadInput {
  readonly requestId: string;
  readonly stepId: string;
  readonly action: "advance" | "observe";
  readonly candidateRef: string;
  readonly targetRef: string | null;
  readonly edgeRef: string | null;
  readonly pendingRelationRef: string;
  readonly moduleRef: string | null;
  readonly specifier: string | null;
  readonly fromFile: string | null;
  readonly fromStepId: string | null;
  readonly observe?: TsJsUnifiedObserveExecutionRequest;
}

export interface TsJsUnifiedStepExecution {
  readonly outcome: "success" | "failed";
  readonly observedFacts: readonly string[];
  /**
   * Optional typed module facts. The file-backed executor always supplies
   * them; compatibility executors may continue to return only legacy strings.
   */
  readonly moduleFacts?: readonly TsJsModuleFact[];
  readonly evidenceRefs: readonly string[];
  readonly coverage: Readonly<{
    readonly modules: readonly string[];
    readonly targetModuleReached: boolean;
    readonly note: string | null;
  }> | null;
  readonly observeProjection?: TsJsUnifiedObserveProjection;
  readonly observeEvidence?: readonly TsJsInitialEvidenceRecord[];
  readonly failure: Readonly<{
    readonly code: string;
    readonly message: string;
    readonly nativeCode: string | null;
  }> | null;
}

/**
 * Real step executor. `read` performs an actual module read and `observe`
 * performs an actual call-site/module observation. Both must return evidence
 * derived from the real read; a failure must be reported as a failed result.
 * No synthetic success is ever produced by this adapter.
 */
export interface TsJsUnifiedStepExecutor {
  read(input: TsJsUnifiedStepReadInput): Promise<TsJsUnifiedStepExecution>;
  observe(input: TsJsUnifiedStepReadInput): Promise<TsJsUnifiedStepExecution>;
}

/**
 * File-backed executor that reads the actual module source under `sourceRoot`
 * and parses it with the repository-pinned TypeScript AST. The returned facts
 * are derived from the parsed source, not from the request.
 */
export function createTsJsFileBackedStepExecutor(
  options: Readonly<{ readonly sourceRoot: string; readonly files?: readonly string[];
    readonly admitReads?: (reads: readonly { readonly file: string; readonly text: string }[]) => void }>,
): TsJsUnifiedStepExecutor {
  const sourceRoot = resolve(options.sourceRoot);
  if (options.files?.some(file => !safeReadSetRelativePath(file))) {
    throw new TypeError("executor files must be repo-relative paths");
  }
  const readSet = options.files === undefined
    ? null
    : new Set(options.files.map(file => resolve(sourceRoot, file)));
  const repoFile = (file: string) => relative(sourceRoot, file).split("\\").join("/");
  const isAuthorizedPhysicalPath = (physicalRoot: string, file: string): boolean => {
    const pathInRepo = relative(physicalRoot, file);
    return safeReadSetRelativePath(pathInRepo) && (readSet === null || readSet.has(resolve(sourceRoot, pathInRepo)));
  };

  const readModule = async (input: TsJsUnifiedStepReadInput, exactCaller: string | null = null): Promise<TsJsUnifiedStepExecution> => {
    const primaryModulePath = exactCaller === null ? resolveMultiStepModulePath(sourceRoot, input) : resolve(sourceRoot, exactCaller);
    if (primaryModulePath === null) {
      return multiStepExecutorFailure(
        "MODULE_UNRESOLVED",
        `cannot resolve module for ${input.moduleRef ?? input.specifier ?? input.stepId}`,
        null,
      );
    }
    const containingModulePath = exactCaller === null ? resolveMultiStepContainingModulePath(sourceRoot, input) : null;
    if (exactCaller === null && input.fromFile !== null && containingModulePath === null) {
      return multiStepExecutorFailure(
        "MODULE_UNRESOLVED",
        `cannot resolve containing module for ${input.fromFile}`,
        null,
      );
    }
    const modulePaths = [...new Set(
      containingModulePath === null
        ? [primaryModulePath]
        : [primaryModulePath, containingModulePath],
    )];
    let moduleReads: readonly {
      readonly moduleRef: string;
      readonly facts: readonly TsJsModuleFact[];
      readonly lines: number;
    }[];
    try {
      let physicalModulePaths = modulePaths;
      const physicalRoot = readSet !== null || exactCaller !== null ? await realpath(sourceRoot) : null;
      if (physicalRoot !== null) {
        const outsideReadSet = readSet === null ? undefined : modulePaths.find(file => !readSet.has(file));
        if (outsideReadSet !== undefined) {
          return multiStepExecutorFailure(
            "MODULE_NOT_IN_READ_SET",
            `module is not in the explicit read set: ${relative(sourceRoot, outsideReadSet)}`,
            null,
          );
        }
        physicalModulePaths = await Promise.all(modulePaths.map(file => realpath(file)));
        for (const file of physicalModulePaths) {
          if (!isAuthorizedPhysicalPath(physicalRoot, file)
            || (exactCaller !== null && file !== resolve(physicalRoot, exactCaller))) {
            return multiStepExecutorFailure(
              "MODULE_NOT_IN_READ_SET",
              "resolved module is not in the explicit read set",
              null,
            );
          }
        }
      }
      const scopedModuleRefs = readSet === null || physicalRoot === null ? null : {
        has(file: string) {
          const candidate = resolve(sourceRoot, file);
          if (!readSet.has(candidate)) return false;
          try {
            const physical = realpathSync(candidate);
            return isAuthorizedPhysicalPath(physicalRoot, physical) && ts.sys.fileExists(physical);
          } catch {
            return false;
          }
        },
      };
      const executedReads = await Promise.all(modulePaths.map(async (modulePath, index) => {
        const text = await readFile(physicalModulePaths[index]!, "utf8");
        const moduleRef = repoFile(modulePath);
        return {
          moduleRef,
          text,
          facts: collectTsJsModuleFactRecords(
            ts.createSourceFile(
              modulePath,
              text,
              ts.ScriptTarget.Latest,
              false,
              scriptKindForPath(modulePath),
            ),
            moduleRef,
            specifier => {
              if (scopedModuleRefs === null) return resolveModuleSpecifierRef(sourceRoot, modulePath, specifier);
              const resolution = resolveLexicalModuleSpecifier(moduleRef, specifier, scopedModuleRefs);
              return resolution.kind === "resolved" ? resolution.file : null;
            },
          ),
          lines: text.split("\n").length,
        };
      }));
      options.admitReads?.(executedReads.map(({ moduleRef, text }) => ({ file: moduleRef, text })));
      moduleReads = executedReads;
    } catch (error) {
      const nativeCode = typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : null;
      return multiStepExecutorFailure(
        nativeCode ?? "READ_FAILED",
        error instanceof Error ? error.message : String(error),
        nativeCode,
      );
    }
    const moduleFacts = uniqueModuleFacts(moduleReads.flatMap(moduleRead => moduleRead.facts));
    const observedFacts = uniqueStrings([
      ...moduleReads.flatMap(moduleRead => [
        `file:${moduleRead.moduleRef}`,
        `lines:${moduleRead.lines}`,
      ]),
      ...moduleFacts.flatMap(fact => fact.legacyFacts),
    ]);
    return {
      outcome: "success",
      observedFacts,
      moduleFacts,
      evidenceRefs: moduleReads.map(moduleRead =>
        `ev:${input.stepId}:${moduleRead.moduleRef}:read`),
      coverage: {
        modules: moduleReads.map(moduleRead => moduleRead.moduleRef),
        targetModuleReached: true,
        note: null,
      },
      failure: null,
    };
  };
  const observe = async (
    input: TsJsUnifiedStepReadInput,
  ): Promise<TsJsUnifiedStepExecution> => {
    const request = input.observe;
    if (request === undefined || request.kind === "legacy_observe") {
      return readModule(input);
    }
    if (request.kind === "call_site") {
      const caller = callerFileFromCallSiteRef(request.targetRef);
      if (input.action !== "observe" || caller === null || !safeReadSetRelativePath(caller) || caller !== input.moduleRef) {
        return multiStepExecutorFailure("MODULE_UNRESOLVED", "observe requires the exact caller of the selected call site", null);
      }
      return readModule(input, caller);
    }
    if (input.action !== "observe") {
      return multiStepExecutorFailure(
        "MODULE_UNRESOLVED",
        `computed observe request received for ${input.action} action`,
        null,
      );
    }
    if (request.targetRef.length === 0 || input.targetRef !== request.targetRef) {
      return multiStepExecutorFailure(
        "MODULE_UNRESOLVED",
        "computed observe target must be one exact call-site reference",
        null,
      );
    }
    const callerFile = callerFileFromCallSiteRef(request.targetRef);
    if (
      callerFile === null
      || callerFile !== request.readSet.callerFile
      || !request.readSet.files.includes(callerFile)
    ) {
      return multiStepExecutorFailure(
        "MODULE_NOT_IN_READ_SET",
        "computed observe caller is not in the explicit read set",
        null,
      );
    }
    if (readSet !== null && resolve(request.readSet.repoRoot) !== sourceRoot) {
      return multiStepExecutorFailure(
        "MODULE_NOT_IN_READ_SET",
        "computed observe repo differs from the executor source root",
        null,
      );
    }
    const readSetFailure = await validateComputedObserveReadSet(request.readSet, readSet);
    if (readSetFailure !== null) return readSetFailure;

    const producerRequest: TsJsSymbolTableRequest = {
      repo: request.readSet.repoRoot,
      language: request.readSet.language,
      scope: ["."],
      files: request.readSet.files,
    };
    const producer = await runTsJsSymbolTable(producerRequest);
    if (producer.status !== "ok") {
      return multiStepExecutorFailure(
        "PRODUCER_OBSERVATION_MISSING",
        `computed producer request failed: ${producer.reasonCode}`,
        null,
      );
    }
    const selection = selectTsJsObservationForCallSite({
      dynamic: producer.result.runtimeSelectorObservations,
      staticSelected: producer.result.staticSelectedSelectorObservations,
      constantComputed: producer.result.constantComputedPropertyObservations,
      callSiteRef: request.targetRef,
    });
    if (selection.kind === "none") {
      return multiStepExecutorFailure(
        "PRODUCER_OBSERVATION_MISSING",
        "computed producer did not observe the selected call site",
        null,
      );
    }
    if (selection.kind === "ambiguous") {
      return multiStepExecutorFailure(
        "PRODUCER_OBSERVATION_AMBIGUOUS",
        "computed producer returned multiple observation variants for the call site",
        null,
      );
    }
    if (selection.kind !== "constant_computed_property") {
      return multiStepExecutorFailure(
        "PRODUCER_OBSERVATION_AMBIGUOUS",
        `computed observe selected ${selection.kind} observation`,
        null,
      );
    }
    const observation = selection.observation;
    const bridge = await request.bridge({
      requestId: input.requestId,
      sampleId: request.sampleId,
      executedStepId: input.stepId,
      previousExecutionStepId: request.previousExecutionStepId,
      candidateRef: input.candidateRef,
      callSiteRef: request.targetRef,
      pendingRelationRef: input.pendingRelationRef,
      requestedDeclaration: request.requestedDeclaration,
      producerRequest,
      producerResult: producer.result,
      observation,
    });
    if (bridge.kind === "rejected") {
      return multiStepExecutorFailure(
        "BRIDGE_ADMISSION_REJECTED",
        bridge.reasons.join("; "),
        null,
      );
    }
    const projectionFailure = validateConstantObserveExecution(
      input,
      request,
      bridge.projection,
      bridge.admittedEvidence,
    );
    if (projectionFailure !== null) {
      return multiStepExecutorFailure(
        "BRIDGE_ADMISSION_REJECTED",
        projectionFailure,
        null,
      );
    }
    const projection = bridge.projection;
    return {
      outcome: "success",
      observedFacts: [
        `selected:${projection.observedDeclarations[0]!.declarationRef}`,
        `module:${projection.observedDeclarations[0]!.moduleRef}`,
        `source-read:${projection.producerSource.rawObservation.sourceReadRef}`,
      ],
      moduleFacts: [],
      evidenceRefs: uniqueStrings([
        ...projection.receipt.evidenceRefs,
        ...bridge.admittedEvidence.map(record => record.id),
      ]),
      coverage: {
        modules: projection.coverage.coveredModules ?? [],
        targetModuleReached: projection.coverage.targetModuleReached ?? false,
        note: projection.coverage.note ?? null,
      },
      observeProjection: bridge.projection,
      observeEvidence: bridge.admittedEvidence,
      failure: null,
    };
  };
  return { read: input => readModule(input), observe };
}

function callerFileFromCallSiteRef(callSiteRef: string): string | null {
  if (!callSiteRef.startsWith("call:")) return null;
  const body = callSiteRef.slice("call:".length);
  const spanStart = body.lastIndexOf("@");
  if (spanStart <= 0) return null;
  const file = body.slice(0, spanStart);
  return file.length === 0 ? null : file;
}

function safeReadSetRelativePath(file: string): boolean {
  if (file.length === 0 || isAbsolute(file) || file.startsWith("\\")) return false;
  return !file.split(/[\\/]/).includes("..");
}

async function validateComputedObserveReadSet(
  readSet: TsJsComputedObserveReadSet,
  allowedFiles: ReadonlySet<string> | null,
): Promise<TsJsUnifiedStepExecution | null> {
  if (readSet.files.length === 0 || !readSet.files.includes(readSet.callerFile)) {
    return multiStepExecutorFailure(
      "MODULE_NOT_IN_READ_SET",
      "computed observe caller must be in readSet.files",
      null,
    );
  }
  let root: string;
  try {
    root = await realpath(readSet.repoRoot);
  } catch (error) {
    const nativeCode = typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : null;
    return multiStepExecutorFailure(
      nativeCode ?? "READ_FAILED",
      error instanceof Error ? error.message : String(error),
      nativeCode,
    );
  }
  for (const file of readSet.files) {
    if (!safeReadSetRelativePath(file)) {
      return multiStepExecutorFailure(
        "MODULE_NOT_IN_READ_SET",
        `computed readSet file is not a safe repo-relative path: ${file}`,
        null,
      );
    }
    if (allowedFiles !== null && !allowedFiles.has(resolve(readSet.repoRoot, file))) {
      return multiStepExecutorFailure(
        "MODULE_NOT_IN_READ_SET",
        `computed module is not in the explicit read set: ${file}`,
        null,
      );
    }
    let resolved: string;
    try {
      resolved = await realpath(resolve(root, file));
    } catch (error) {
      const nativeCode = typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : null;
      return multiStepExecutorFailure(
        nativeCode ?? "READ_FAILED",
        error instanceof Error ? error.message : String(error),
        nativeCode,
      );
    }
    const relativeToRoot = relative(root, resolved);
    if (
      relativeToRoot === ""
      || relativeToRoot.startsWith("..")
      || isAbsolute(relativeToRoot)
    ) {
      return multiStepExecutorFailure(
        "MODULE_NOT_IN_READ_SET",
        `computed readSet file escapes the repo root: ${file}`,
        null,
      );
    }
    if (allowedFiles !== null && !allowedFiles.has(resolve(readSet.repoRoot, relativeToRoot))) {
      return multiStepExecutorFailure(
        "MODULE_NOT_IN_READ_SET",
        `resolved computed module is not in the explicit read set: ${file}`,
        null,
      );
    }
  }
  return null;
}

function validateConstantObserveExecution(
  input: TsJsUnifiedStepReadInput,
  request: Extract<
    TsJsUnifiedObserveExecutionRequest,
    { readonly kind: "constant_computed_property_v1" }
  >,
  projection: TsJsUnifiedObserveProjection,
  admittedEvidence: readonly TsJsInitialEvidenceRecord[],
): string | null {
  if (
    projection.executedStepId !== input.stepId
    || projection.producerSource.executedStepId !== input.stepId
    || projection.previousExecutionStepId !== request.previousExecutionStepId
    || projection.producerSource.previousExecutionStepId
      !== request.previousExecutionStepId
    || projection.candidateRef !== input.candidateRef
    || projection.producerSource.candidateRef !== input.candidateRef
    || projection.producerSource.sampleId !== request.sampleId
    || projection.producerSource.requestRef !== input.requestId
    || projection.currentRelation.pendingRelationRef !== input.pendingRelationRef
    || projection.producerSource.pendingRelationRef !== input.pendingRelationRef
    || projection.currentRelation.callSiteRef !== request.targetRef
    || projection.producerSource.callSiteRef !== request.targetRef
    || projection.receipt.fromStepId !== input.stepId
    || projection.receipt.pendingRelationRef !== input.pendingRelationRef
    || projection.receipt.optionSemantics !== "observe"
    || projection.receipt.receiptId
      !== projection.producerSource.rawObservation.sourceReadReceipt.receiptId
  ) {
    return "computed observe projection tuple mismatch";
  }
  const stateRef = admittedEvidence[0]?.stateRef;
  if (
    stateRef === undefined
    || admittedEvidence.some(record => record.stateRef !== stateRef)
  ) {
    return "computed observe admissions are not bound to one state";
  }
  const admittedIds = new Set(admittedEvidence.map(record => record.id));
  if (admittedIds.size !== admittedEvidence.length) {
    return "computed observe admissions contain duplicate ids";
  }
  const sourceReadRecords = admittedEvidence.filter(record =>
    record.payload.kind === "source_read_receipt");
  const sourceModuleFile = projection.producerSource.rawObservation.selection.sourceModuleFile;
  if (
    admittedEvidence.length !== 4
    || sourceReadRecords.length !== 2
    || admittedEvidence.filter(record =>
      record.payload.kind === "import_binding_observation").length !== 1
    || admittedEvidence.filter(record =>
      record.payload.kind === "declaration_identity_observation").length !== 1
    || projection.observedDeclarations.length !== 1
    || projection.observedBindings.length !== 1
    || !sourceReadRecords.some(record =>
      record.payload.kind === "source_read_receipt"
      && record.payload.modules?.some(module => module.file === sourceModuleFile))
    || !sourceReadRecords.some(record =>
      record.payload.kind === "source_read_receipt"
      && record.payload.modules?.some(module => module.file !== sourceModuleFile))
  ) {
    return "computed observe admission records are incomplete";
  }
  const expectedEvidence = constantComputedAdmissionRecords(projection, stateRef);
  if (!isDeepStrictEqual(expectedEvidence, admittedEvidence)) {
    return "computed observe admission records do not match the projection";
  }
  return null;
}

function resolveMultiStepContainingModulePath(
  sourceRoot: string,
  input: TsJsUnifiedStepReadInput,
): string | null {
  if (input.fromFile === null) return null;
  return resolveMultiStepModulePath(sourceRoot, {
    ...input,
    moduleRef: input.fromFile,
    specifier: null,
  });
}

function multiStepExecutorFailure(
  code: string,
  message: string,
  nativeCode: string | null,
): TsJsUnifiedStepExecution {
  return {
    outcome: "failed",
    observedFacts: [],
    evidenceRefs: [],
    coverage: null,
    failure: { code, message, nativeCode },
  };
}

function scriptKindForPath(path: string): ts.ScriptKind {
  if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (path.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (path.endsWith(".js") || path.endsWith(".mjs") || path.endsWith(".cjs")) return ts.ScriptKind.JS;
  if (path.endsWith(".json")) return ts.ScriptKind.JSON;
  return ts.ScriptKind.TS;
}

function resolveMultiStepModulePath(
  sourceRoot: string,
  input: TsJsUnifiedStepReadInput,
): string | null {
  const candidates: string[] = [];
  if (input.moduleRef !== null) {
    const stripped = stripModuleScheme(input.moduleRef);
    candidates.push(isAbsolute(stripped) ? stripped : join(sourceRoot, stripped));
  }
  if (input.specifier !== null && input.specifier.startsWith(".")) {
    const fromDirectory = input.fromFile === null
      ? sourceRoot
      : join(sourceRoot, dirname(stripModuleScheme(input.fromFile)));
    candidates.push(resolve(fromDirectory, input.specifier));
  }
  for (const candidate of candidates) {
    for (const variant of modulePathVariants(candidate)) {
      if (ts.sys.fileExists(variant) && !ts.sys.directoryExists(variant)) return variant;
    }
  }
  return null;
}

function modulePathVariants(path: string): readonly string[] {
  return [
    path,
    `${path}.ts`,
    `${path}.tsx`,
    `${path}.js`,
    `${path}.mjs`,
    `${path}.cjs`,
    join(path, "index.ts"),
    join(path, "index.tsx"),
    join(path, "index.js"),
  ];
}

function resolveModuleSpecifierRef(
  sourceRoot: string,
  containingModulePath: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const candidate = resolve(dirname(containingModulePath), specifier);
  for (const variant of modulePathVariants(candidate)) {
    if (ts.sys.fileExists(variant) && !ts.sys.directoryExists(variant)) {
      return relative(sourceRoot, variant).split("\\").join("/");
    }
  }
  return null;
}

function collectTsJsModuleFactRecords(
  sourceFile: ts.SourceFile,
  engineRelativePath: string,
  resolveSpecifier: (specifier: string) => string | null,
): readonly TsJsModuleFact[] {
  if (sourceFile.isDeclarationFile) return [];
  const facts: TsJsModuleFact[] = [];
  const nestedStatements: ts.Node[] = [];
  const hasNamedExportModifier = (node: ts.Node): boolean => {
    const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
    return modifiers.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
      && !modifiers.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword);
  };
  const hasDeclareModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(
      modifier => modifier.kind === ts.SyntaxKind.DeclareKeyword,
    ) === true;
  const pushDeclaration = (name: string, exported: boolean): void => {
    facts.push({
      kind: "declaration",
      moduleRef: engineRelativePath,
      name,
      sourceName: null,
      localName: null,
      exportedAlias: null,
      moduleSpecifierRaw: null,
      resolvedModuleRef: null,
      sourceTargetRef: `mod:${engineRelativePath}#top:${name}`,
      legacyFacts: [`decl:${name}`],
    });
    if (exported) {
      facts.push({
        kind: "export",
        moduleRef: engineRelativePath,
        name,
        sourceName: name,
        localName: name,
        exportedAlias: name,
        moduleSpecifierRaw: null,
        resolvedModuleRef: null,
        sourceTargetRef: `mod:${engineRelativePath}#top:${name}`,
        legacyFacts: [`export:${name}`],
      });
    }
  };
  const pushVariableDeclarations = (list: ts.VariableDeclarationList, exported: boolean): void => {
    const names = new Set<string>();
    for (const declaration of list.declarations) {
      collectBindingNames(declaration.name, names);
    }
    for (const name of names) pushDeclaration(name, exported);
  };
  for (const statement of sourceFile.statements) {
    if (hasDeclareModifier(statement)) continue;
    if (
      ((ts.isFunctionDeclaration(statement) && statement.body !== undefined)
        || ts.isClassDeclaration(statement)
        || ts.isEnumDeclaration(statement))
      && statement.name !== undefined
    ) {
      pushDeclaration(statement.name.text, hasNamedExportModifier(statement));
    } else if (ts.isVariableStatement(statement)) {
      pushVariableDeclarations(statement.declarationList, hasNamedExportModifier(statement));
    } else if (ts.isImportDeclaration(statement)
      && ts.isStringLiteral(statement.moduleSpecifier)) {
      const importClause = statement.importClause;
      if (importClause?.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier.text;
      const resolvedModuleRef = resolveSpecifier(specifier);
      if (importClause === undefined) {
        facts.push({
          kind: "import",
          moduleRef: engineRelativePath,
          name: null,
          sourceName: "*",
          localName: null,
          exportedAlias: null,
          moduleSpecifierRaw: specifier,
          resolvedModuleRef,
          sourceTargetRef: resolvedModuleRef === null ? null : `mod:${resolvedModuleRef}#top:*`,
          legacyFacts: [`import:*<-${specifier}`],
        });
      } else {
        if (importClause.name !== undefined) {
          facts.push({
            kind: "import",
            moduleRef: engineRelativePath,
            name: importClause.name.text,
            sourceName: "default",
            localName: importClause.name.text,
            exportedAlias: null,
            moduleSpecifierRaw: specifier,
            resolvedModuleRef,
            sourceTargetRef: resolvedModuleRef === null ? null : `mod:${resolvedModuleRef}#top:default`,
            legacyFacts: [`import:${importClause.name.text}<-${specifier}`],
          });
        }
        const namedBindings = importClause.namedBindings;
        if (namedBindings !== undefined && ts.isNamespaceImport(namedBindings)) {
          facts.push({
            kind: "import",
            moduleRef: engineRelativePath,
            name: namedBindings.name.text,
            sourceName: "*",
            localName: namedBindings.name.text,
            exportedAlias: null,
            moduleSpecifierRaw: specifier,
            resolvedModuleRef,
            sourceTargetRef: resolvedModuleRef === null ? null : `mod:${resolvedModuleRef}#top:*`,
            legacyFacts: [`import:${namedBindings.name.text}<-${specifier}`],
          });
        } else if (namedBindings !== undefined && ts.isNamedImports(namedBindings)) {
          for (const element of namedBindings.elements) {
            if (element.isTypeOnly) continue;
            const sourceName = element.propertyName?.text ?? element.name.text;
            const localName = element.name.text;
            facts.push({
              kind: "import",
              moduleRef: engineRelativePath,
              name: localName,
              sourceName,
              localName,
              exportedAlias: null,
              moduleSpecifierRaw: specifier,
              resolvedModuleRef,
              sourceTargetRef: resolvedModuleRef === null
                ? null
                : `mod:${resolvedModuleRef}#top:${sourceName}`,
              legacyFacts: [`import:${sourceName} as ${localName}<-${specifier}`],
            });
          }
        }
      }
    } else if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier !== undefined
        && ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : null;
      const resolvedModuleRef = specifier === null
        ? null
        : resolveSpecifier(specifier);
      if (specifier !== null && statement.exportClause !== undefined
        && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (element.isTypeOnly) continue;
          const sourceName = element.propertyName?.text ?? element.name.text;
          const exportedName = element.name.text;
          facts.push({
            kind: "re_export",
            moduleRef: engineRelativePath,
            name: exportedName,
            sourceName,
            localName: exportedName,
            exportedAlias: exportedName,
            moduleSpecifierRaw: specifier,
            resolvedModuleRef,
            sourceTargetRef: resolvedModuleRef === null
              ? null
              : `mod:${resolvedModuleRef}#top:${sourceName}`,
            legacyFacts: uniqueStrings([
              `export:${exportedName}`,
              `reexport:${sourceName}<-${specifier}`,
              ...(exportedName === sourceName
                ? []
                : [`reexport:${exportedName}<-${specifier}`]),
            ]),
          });
        }
      } else if (specifier !== null && statement.exportClause === undefined) {
        facts.push({
          kind: "re_export",
          moduleRef: engineRelativePath,
          name: "*",
          sourceName: "*",
          localName: "*",
          exportedAlias: "*",
          moduleSpecifierRaw: specifier,
          resolvedModuleRef,
          sourceTargetRef: resolvedModuleRef === null ? null : `mod:${resolvedModuleRef}#top:*`,
          legacyFacts: [`export:*`, `reexport:*<-${specifier}`],
        });
      } else if (specifier === null && statement.exportClause !== undefined
        && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          if (element.isTypeOnly) continue;
          const sourceName = element.propertyName?.text ?? element.name.text;
          const exportedName = element.name.text;
          facts.push({
            kind: "export",
            moduleRef: engineRelativePath,
            name: exportedName,
            sourceName,
            localName: exportedName,
            exportedAlias: exportedName,
            moduleSpecifierRaw: null,
            resolvedModuleRef: null,
            sourceTargetRef: `mod:${engineRelativePath}#top:${sourceName}`,
            legacyFacts: [`export:${exportedName}`],
          });
        }
      }
    } else {
      nestedStatements.push(statement);
    }
  }
  // Module-level var declarations can be nested in statements such as if or for.
  for (let index = 0; index < nestedStatements.length; index += 1) {
    const node = nestedStatements[index]!;
    if (hasDeclareModifier(node) || ts.isFunctionLike(node) || ts.isClassLike(node)
      || ts.isModuleDeclaration(node) || ts.isTypeNode(node)) continue;
    if (ts.isVariableDeclarationList(node)) {
      if ((node.flags & ts.NodeFlags.BlockScoped) === 0) pushVariableDeclarations(node, false);
      continue;
    }
    ts.forEachChild(node, child => { nestedStatements.push(child); });
  }
  // A local export specifier does not prove that a named import is a runtime value.
  const localValues = new Set(facts.filter(fact => fact.kind === "declaration").map(fact => fact.name));
  return facts.filter(fact => fact.kind !== "export" || (fact.sourceName !== null && localValues.has(fact.sourceName)));
}

/**
 * Compatibility executors may return only legacy string facts. Derive weak
 * declaration/export facts from them, never import/re-export pairings: a
 * relation edge still requires its full tuple from the executor.
 */
function moduleFactsFromLegacyObservations(
  observedFacts: readonly string[],
  moduleRef: string | null,
): readonly TsJsModuleFact[] {
  const normalizedModuleRef = moduleRef ?? "observed-module";
  const facts: TsJsModuleFact[] = [];
  for (const observedFact of observedFacts) {
    const declaration = /^decl:(.+)$/.exec(observedFact);
    if (declaration !== null) {
      const name = declaration[1]!;
      facts.push({
        kind: "declaration",
        moduleRef: normalizedModuleRef,
        name,
        sourceName: null,
        localName: null,
        exportedAlias: null,
        moduleSpecifierRaw: null,
        resolvedModuleRef: null,
        sourceTargetRef: `mod:${normalizedModuleRef}#top:${name}`,
        legacyFacts: [observedFact],
      });
    }
    const exportFact = /^export:(.+)$/.exec(observedFact);
    if (exportFact !== null) {
      const name = exportFact[1]!;
      facts.push({
        kind: "export",
        moduleRef: normalizedModuleRef,
        name,
        sourceName: name,
        localName: name,
        exportedAlias: name,
        moduleSpecifierRaw: null,
        resolvedModuleRef: null,
        sourceTargetRef: `mod:${normalizedModuleRef}#top:${name}`,
        legacyFacts: [observedFact],
      });
    }
  }
  return facts;
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function relationTargetCondition(
  episode: RelationStepEpisode,
  episodes: readonly RelationStepEpisode[] = [episode],
): RelationTargetCondition {
  const declaration = episode.requestedDeclaration ?? null;
  const edgesByRef = new Map<string, RelationEdgeCondition>();
  const requiredEdgeRefs = new Set<string>();
  for (const candidateEpisode of episodes) {
    for (const obligation of candidateEpisode.remainingObligations ?? []) {
      requiredEdgeRefs.add(obligation.ref);
    }
  }
  for (const candidateEpisode of episodes) {
    for (const edge of candidateEpisode.observedBindings ?? []) {
      if (!requiredEdgeRefs.has(edge.edgeRef)) continue;
      if (edgesByRef.has(edge.edgeRef)) continue;
      const sourceModuleRef = edge.sourceModule.state === "known"
        ? edge.sourceModule.value ?? null
        : null;
      edgesByRef.set(edge.edgeRef, {
        edgeRef: edge.edgeRef,
        edgeKind: edge.edgeKind,
        sourceName: edge.sourceName,
        targetName: edge.targetName,
        sourceModuleRef,
        moduleSpecifierRaw: edge.moduleSpecifierRaw,
        expectedFacts: expectedBindingFacts(edge),
        expectedBinding: relationBindingIdentity(edge),
      });
    }
  }
  return {
    relationRef: episode.pendingRelationRef ?? episode.targetRef,
    declarationRef: declaration?.declarationRef ?? null,
    moduleRef: declaration?.moduleRef ?? null,
    name: declaration?.name ?? null,
    kind: declaration?.kind ?? null,
    edges: [...edgesByRef.values()],
  };
}

function relationTargetRef(condition: RelationTargetCondition): string {
  return condition.declarationRef ?? condition.relationRef;
}

function symbolPart(ref: string | null): string | null {
  if (ref === null) return null;
  const hash = ref.lastIndexOf("#");
  if (hash < 0) return null;
  const fragment = ref.slice(hash + 1);
  const colon = fragment.lastIndexOf(":");
  return colon >= 0 ? fragment.slice(colon + 1) : fragment;
}

function targetDeclarationName(condition: RelationTargetCondition): string | null {
  return condition.name ?? symbolPart(condition.declarationRef);
}

function stripModuleScheme(ref: string): string {
  return ref.replace(/^(?:mod|module):/, "");
}

function normalizeModulePath(ref: string | null): string | null {
  if (ref === null) return null;
  const withoutScheme = stripModuleScheme(ref);
  const declarationModule = withoutScheme.split("#", 1)[0]!;
  return declarationModule.replace(/^\.\//, "");
}

function targetDeclarationModule(condition: RelationTargetCondition): string | null {
  return normalizeModulePath(condition.moduleRef)
    ?? normalizeModulePath(condition.declarationRef)
    ?? null;
}

function sameModulePath(left: string | null, right: string | null): boolean {
  const normalizedLeft = normalizeModulePath(left);
  const normalizedRight = normalizeModulePath(right);
  return normalizedLeft !== null && normalizedLeft === normalizedRight;
}

function normalizeSourceTargetRef(ref: string | null): string | null {
  if (ref === null) return null;
  const normalizedModule = normalizeModulePath(ref);
  if (normalizedModule === null) return null;
  const hash = ref.indexOf("#");
  return hash < 0 ? normalizedModule : `${normalizedModule}${ref.slice(hash)}`;
}

function normalizeBindingIdentity(identity: RelationBindingIdentity): RelationBindingIdentity {
  return {
    ...identity,
    containingModuleRef: normalizeModulePath(identity.containingModuleRef),
    sourceModuleRef: normalizeModulePath(identity.sourceModuleRef),
    sourceTargetRef: normalizeSourceTargetRef(identity.sourceTargetRef),
  };
}

function sameBindingIdentity(
  left: RelationBindingIdentity,
  right: RelationBindingIdentity,
): boolean {
  const normalizedLeft = normalizeBindingIdentity(left);
  const normalizedRight = normalizeBindingIdentity(right);
  return normalizedLeft.edgeKind === normalizedRight.edgeKind
    && normalizedLeft.containingModuleRef === normalizedRight.containingModuleRef
    && normalizedLeft.sourceModuleRef === normalizedRight.sourceModuleRef
    && normalizedLeft.sourceName === normalizedRight.sourceName
    && normalizedLeft.localName === normalizedRight.localName
    && normalizedLeft.exportedAlias === normalizedRight.exportedAlias
    && normalizedLeft.moduleSpecifierRaw === normalizedRight.moduleSpecifierRaw
    && normalizedLeft.sourceTargetRef === normalizedRight.sourceTargetRef;
}

function relationBindingIdentity(edge: BindingEdge): RelationBindingIdentity {
  const containingModuleRef = edge.targetModule.state === "known"
    ? edge.targetModule.value ?? null
    : null;
  const sourceModuleRef = edge.sourceModule.state === "known"
    ? edge.sourceModule.value ?? null
    : null;
  return {
    edgeKind: edge.edgeKind,
    containingModuleRef,
    sourceModuleRef,
    sourceName: edge.sourceName,
    localName: edge.targetName,
    exportedAlias: edge.edgeKind === "re_export" ? edge.targetName : null,
    moduleSpecifierRaw: edge.moduleSpecifierRaw,
    sourceTargetRef: sourceModuleRef === null
      ? null
      : `mod:${normalizeModulePath(sourceModuleRef)}#top:${edge.sourceName}`,
  };
}

function expectedBindingFacts(edge: BindingEdge): readonly string[] {
  const binding = relationBindingIdentity(edge);
  const containing = normalizeModulePath(binding.containingModuleRef) ?? "?";
  const source = normalizeModulePath(binding.sourceModuleRef) ?? "?";
  if (edge.edgeKind === "re_export") {
    return [
      `binding:re_export:${containing}<-${binding.moduleSpecifierRaw ?? "?"}`
      + `<-${source}#${binding.sourceName}`
      + ` as ${binding.localName ?? "?"}`
      + ` -> ${binding.exportedAlias ?? "?"}`,
    ];
  }
  if (edge.edgeKind === "import") {
    return [
      `binding:import:${containing}<-${binding.moduleSpecifierRaw ?? "?"}`
      + `<-${source}#${binding.sourceName}`
      + ` as ${binding.localName ?? "?"}`,
    ];
  }
  return [`binding:${edge.edgeKind}:${containing}#${edge.targetName}`];
}

function moduleFactsForModule(
  moduleFacts: readonly TsJsModuleFact[],
  moduleRef: string | null,
): readonly TsJsModuleFact[] {
  const normalized = normalizeModulePath(moduleRef);
  if (normalized === null) return [];
  return moduleFacts.filter(fact => normalizeModulePath(fact.moduleRef) === normalized);
}

function moduleFactExportsName(fact: TsJsModuleFact, name: string): boolean {
  return (fact.kind === "export" && fact.name === name)
    || (fact.kind === "re_export"
      && (fact.exportedAlias === name || fact.localName === name));
}

function moduleFactDeclaresOrExportsName(fact: TsJsModuleFact, name: string): boolean {
  return (fact.kind === "declaration" && fact.name === name)
    || moduleFactExportsName(fact, name);
}

function sameImportBinding(fact: TsJsModuleFact, edge: BindingEdge): boolean {
  return fact.kind === "import"
    && sameModulePath(fact.moduleRef, edge.targetModule.value ?? null)
    && fact.sourceName === edge.sourceName
    && fact.localName === edge.targetName
    && fact.moduleSpecifierRaw === edge.moduleSpecifierRaw
    && sameModulePath(fact.resolvedModuleRef, edge.sourceModule.value ?? null);
}

function sameReexportBinding(fact: TsJsModuleFact, edge: BindingEdge): boolean {
  return fact.kind === "re_export"
    && sameModulePath(fact.moduleRef, edge.targetModule.value ?? null)
    && fact.sourceName === edge.sourceName
    && fact.localName === edge.targetName
    && fact.exportedAlias === edge.targetName
    && fact.moduleSpecifierRaw === edge.moduleSpecifierRaw
    && sameModulePath(fact.resolvedModuleRef, edge.sourceModule.value ?? null);
}

function uniqueModuleFacts(
  facts: readonly TsJsModuleFact[],
): readonly TsJsModuleFact[] {
  const seen = new Set<string>();
  return facts.filter(fact => {
    const key = JSON.stringify(fact);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function verifyBindingAgainstModuleFacts(
  stepId: string,
  edge: BindingEdge,
  moduleFacts: readonly TsJsModuleFact[],
  observedModuleRef: string | null,
  evidenceRefs: readonly string[],
  phase: MultiStepBindingVerification["phase"],
): MultiStepBindingVerification {
  const expectedBinding = relationBindingIdentity(edge);
  const matchedModuleFacts: TsJsModuleFact[] = [];
  let failureReason: string | null = null;
  const observedEdgeModuleRef = edge.edgeKind === "import"
    ? normalizeModulePath(expectedBinding.containingModuleRef)
    : edge.edgeKind === "re_export"
      ? normalizeModulePath(expectedBinding.sourceModuleRef)
      : observedModuleRef;

  if (edge.edgeKind === "import") {
    const containingFacts = moduleFactsForModule(moduleFacts, expectedBinding.containingModuleRef);
    if (containingFacts.length === 0) {
      failureReason = "containing_module_not_observed";
    }
    const importFacts = containingFacts.filter(fact => fact.kind === "import");
    const exactImport = importFacts.find(fact => sameImportBinding(fact, edge));
    if (exactImport !== undefined) {
      matchedModuleFacts.push(exactImport);
    } else if (failureReason === null) {
      failureReason = "import_tuple_mismatch";
    }
    // An import edge's read proves the exact source-module export named by
    // the observed binding. The containing module is part of the same current
    // read; an unread containing module can never be treated as a passing
    // absence of an import.
    const sourceExports = moduleFactsForModule(moduleFacts, expectedBinding.sourceModuleRef)
      .filter(fact => moduleFactExportsName(fact, edge.sourceName));
    if (sourceExports.length > 0) {
      matchedModuleFacts.push(sourceExports[0]!);
    } else if (failureReason === null) {
      failureReason = "source_module_does_not_export_source_name";
    }
  } else if (edge.edgeKind === "re_export") {
    const containingFacts = moduleFactsForModule(moduleFacts, expectedBinding.containingModuleRef);
    if (containingFacts.length === 0) {
      failureReason = "containing_module_not_observed";
    }
    const exactReexport = containingFacts
      .filter(fact => fact.kind === "re_export")
      .find(fact => sameReexportBinding(fact, edge));
    if (exactReexport !== undefined) {
      matchedModuleFacts.push(exactReexport);
    } else if (failureReason === null) {
      failureReason = "reexport_tuple_mismatch";
    }
    const sourceFacts = moduleFactsForModule(moduleFacts, expectedBinding.sourceModuleRef);
    const sourceExports = sourceFacts.filter(fact =>
      moduleFactExportsName(fact, edge.sourceName));
    if (sourceExports.length > 0) {
      matchedModuleFacts.push(sourceExports[0]!);
    } else if (failureReason === null) {
      failureReason = sourceFacts.length === 0
        ? "source_module_not_observed"
        : "source_module_declaration_missing";
    }
  } else {
    const moduleRef = expectedBinding.sourceModuleRef ?? expectedBinding.containingModuleRef;
    const declarationFacts = moduleFactsForModule(moduleFacts, moduleRef)
      .filter(fact => moduleFactDeclaresOrExportsName(fact, edge.targetName));
    if (declarationFacts.length > 0) {
      matchedModuleFacts.push(declarationFacts[0]!);
    } else {
      failureReason = "declaration_missing";
    }
  }

  const uniqueMatched = uniqueModuleFacts(matchedModuleFacts);
  return {
    stepId,
    edgeRef: edge.edgeRef,
    edgeKind: edge.edgeKind,
    sourceName: edge.sourceName,
    targetName: edge.targetName,
    sourceModuleRef: expectedBinding.sourceModuleRef,
    moduleSpecifierRaw: edge.moduleSpecifierRaw,
    observedModuleRef: observedEdgeModuleRef,
    expectedBinding,
    expectedFacts: expectedBindingFacts(edge),
    matchedModuleFacts: uniqueMatched,
    matchedFacts: uniqueStrings(uniqueMatched.flatMap(fact => fact.legacyFacts)),
    verified: failureReason === null && uniqueMatched.length > 0,
    failureReason: failureReason
      ?? (uniqueMatched.length > 0 ? null : "binding_not_observed"),
    phase,
    evidenceRefs,
  };
}

function bindingVerificationForExecution(
  stepId: string,
  edge: BindingEdge,
  execution: TsJsUnifiedStepExecution,
  observedModuleRef: string | null,
  moduleFacts: readonly TsJsModuleFact[],
): MultiStepBindingVerification {
  return verifyBindingAgainstModuleFacts(
    stepId,
    edge,
    moduleFacts,
    observedModuleRef,
    execution.evidenceRefs,
    "executed",
  );
}

function targetDeclarationReached(
  condition: RelationTargetCondition,
  observations: readonly MultiStepReadObservation[],
  verifications: readonly MultiStepBindingVerification[],
): boolean {
  const name = targetDeclarationName(condition);
  const modulePath = targetDeclarationModule(condition);
  if (name === null || modulePath === null) return false;
  const targetRead = observations.filter(observation =>
    observation.moduleRefs.some(moduleRef => sameModulePath(moduleRef, modulePath))).at(-1);
  const facts = moduleFactsForModule(targetRead?.moduleFacts ?? [], modulePath);
  if (!facts.some(fact => fact.kind === "declaration" && fact.name === name)
    || !facts.some(fact => fact.kind === "export" && fact.name === name && fact.sourceName === name)) {
    return false;
  }
  return verifications.some(verification =>
    verification.phase === "executed"
    && verification.verified
    && verification.sourceName === name
    && sameModulePath(verification.sourceModuleRef, modulePath),
  );
}

function actualDeclarationFromRead(
  episode: RelationStepEpisode,
  executedStepId: string,
  verification: MultiStepBindingVerification,
  observations: readonly MultiStepReadObservation[],
  moduleFacts: readonly TsJsModuleFact[],
): DeclarationIdentity | null {
  if (verification.edgeKind !== "import") return null;
  if (!verification.verified || verification.stepId !== executedStepId) return null;
  if (verification.evidenceRefs.length === 0) return null;
  const sourceModule = normalizeModulePath(verification.sourceModuleRef);
  if (sourceModule === null) return null;
  const selectedEdge = (episode.observedBindings ?? []).filter(edge =>
    edge.edgeRef === verification.edgeRef
    && sameBindingIdentity(relationBindingIdentity(edge), verification.expectedBinding));
  if (selectedEdge.length !== 1) return null;
  const edge = selectedEdge[0]!;
  if (!edgeCallSiteRefMatches(episode, edge)) return null;
  const reads = observations.filter(observation =>
    observation.stepId === verification.stepId
    && observation.moduleRefs.some(ref => sameModulePath(ref, sourceModule)));
  if (reads.length !== 1) return null;
  const read = reads[0]!;
  const readFacts = uniqueModuleFacts([
    ...read.moduleFacts,
    ...moduleFactsForModule(moduleFacts, sourceModule),
  ]);
  const declarations = readFacts.filter(fact =>
    fact.kind === "declaration" && fact.name === verification.sourceName);
  const exports = readFacts.filter(fact =>
    fact.kind === "export" && fact.name === verification.sourceName);
  if (declarations.length !== 1 || exports.length !== 1) return null;
  const observed = (episode.observedDeclarations ?? []).filter(declaration =>
    declaration.declarationRef === `decl:${sourceModule}#top:${verification.sourceName}`);
  if (observed.length !== 1) return null;
  return {
    ...observed[0]!,
    evidenceRefs: uniqueStrings([...read.evidenceRefs, ...verification.evidenceRefs]),
  };
}

function edgeCallSiteRefMatches(episode: RelationStepEpisode, edge: BindingEdge): boolean {
  if (edge.callSiteRef === null) return true;
  return edge.callSiteRef === (episode.callSiteRef ?? null);
}

function currentRelationFromRealFacts(
  episode: RelationStepEpisode,
  condition: RelationTargetCondition,
  facts: readonly string[],
  observations: readonly MultiStepReadObservation[],
  moduleFacts: readonly TsJsModuleFact[],
  verifications: readonly MultiStepBindingVerification[],
  evidenceRefs: readonly string[],
  executedStepId: string,
  verification: MultiStepBindingVerification | null,
): CurrentRelationProjection {
  const failed = verifications.find(verification => !verification.verified) ?? null;
  const callSiteRef = episode.callSiteRef ?? episode.currentRelation?.callSiteRef ?? "";
  const currentVerification = verification !== null && verification.phase === "executed"
    && verification.stepId === executedStepId
    && verification.edgeKind === "import"
    ? verification
    : null;
  if (currentVerification === null) {
    const reached = targetDeclarationReached(condition, observations, verifications);
    if (reached && condition.declarationRef !== null) {
      const declaration: DeclarationIdentity = {
        declarationRef: condition.declarationRef,
        moduleRef: condition.moduleRef,
        name: targetDeclarationName(condition) ?? "",
        role: "export",
        kind: condition.kind ?? "unknown",
        evidenceRefs,
      };
      return {
        pendingRelationRef: condition.relationRef,
        callSiteRef,
        binding: {
          state: "known",
          value: {
            symbolRef: `symbol:${condition.declarationRef}`,
            callSiteRef,
            role: "export",
            bindingMode: "bound",
            resolution: {
              status: "resolved",
              declarationRef: condition.declarationRef,
              moduleRef: condition.moduleRef,
              evidenceRefs,
            },
            declarationRefs: [declaration],
            scopeRef: null,
            evidenceRefs,
          },
          evidenceRefs,
        },
      };
    }
  }
  const actualDeclaration = currentVerification === null
    ? null
    : actualDeclarationFromRead(
        episode,
        executedStepId,
        currentVerification,
        observations,
        moduleFacts,
      );
  if (actualDeclaration !== null) {
    const actualModuleRef = actualDeclaration.moduleRef;
    const actualSymbolRef = `symbol:${actualDeclaration.declarationRef}`;
    const declaration: DeclarationIdentity = {
      declarationRef: actualDeclaration.declarationRef,
      moduleRef: actualModuleRef,
      name: actualDeclaration.name,
      role: actualDeclaration.role,
      kind: actualDeclaration.kind,
      evidenceRefs: actualDeclaration.evidenceRefs,
    };
    return {
      pendingRelationRef: condition.relationRef,
      callSiteRef,
      binding: {
        state: "known",
        value: {
          symbolRef: actualSymbolRef,
          callSiteRef,
          role: actualDeclaration.role,
          bindingMode: "bound",
          resolution: {
            status: "resolved",
            declarationRef: actualDeclaration.declarationRef,
            moduleRef: actualModuleRef,
            evidenceRefs: actualDeclaration.evidenceRefs,
          },
          declarationRefs: [declaration],
          scopeRef: null,
          evidenceRefs: actualDeclaration.evidenceRefs,
        },
        evidenceRefs: actualDeclaration.evidenceRefs,
      },
    };
  }
  return {
    pendingRelationRef: condition.relationRef,
    callSiteRef,
    binding: {
      state: failed === null ? "not_observed" : "unsupported",
      ...(failed === null
        ? { reason: "not_requested" as const }
        : { reason: "observation_failed" as const }),
      evidenceRefs: failed?.evidenceRefs ?? evidenceRefs,
    },
  };
}

function updatedBindingEdge(
  edge: BindingEdge,
  verification: MultiStepBindingVerification,
): BindingEdge {
  return {
    ...edge,
    sourceContent: verification.verified
      ? {
          state: "observed" as const,
          resultRefs: verification.matchedFacts,
          reason: null,
          evidenceRefs: verification.evidenceRefs,
        }
      : {
          state: "failed" as const,
          resultRefs: [],
          reason: "observation_failed" as const,
          evidenceRefs: verification.evidenceRefs,
        },
    visibility: verification.verified
      ? {
          state: "known" as const,
          value: "reachable" as const,
          evidenceRefs: verification.evidenceRefs,
        }
      : {
          state: "unsupported" as const,
          reason: "observation_failed" as const,
          evidenceRefs: verification.evidenceRefs,
        },
    evidenceRefs: uniqueStrings([...edge.evidenceRefs, ...verification.evidenceRefs]),
  };
}

function deriveEpisodeFromRealFacts(
  nextEpisode: RelationStepEpisode,
  condition: RelationTargetCondition,
  executedStepId: string,
  verification: MultiStepBindingVerification | null,
  facts: readonly string[],
  moduleFacts: readonly TsJsModuleFact[],
  observations: readonly MultiStepReadObservation[],
  verifications: readonly MultiStepBindingVerification[],
  readEvidenceRefs: readonly string[],
): {
  readonly episode: RelationStepEpisode;
  readonly followUpFailure: MultiStepBindingVerification | null;
} {
  const observedBindings: BindingEdge[] = [];
  const moduleReads = observations.filter(observation => observation.kind === "module");
  let followUpFailure: MultiStepBindingVerification | null = null;
  for (const edge of nextEpisode.observedBindings ?? []) {
    if (verification !== null && edge.edgeRef === verification.edgeRef) {
      observedBindings.push(updatedBindingEdge(edge, verification));
      continue;
    }
    const bindingIdentity = relationBindingIdentity(edge);
    const requiredModuleRefs = [
      bindingIdentity.containingModuleRef,
      bindingIdentity.sourceModuleRef,
    ].filter((moduleRef): moduleRef is string => moduleRef !== null);
    const everyRequiredModuleObserved = requiredModuleRefs.every(moduleRef =>
      moduleReads.some(observation =>
        observation.moduleRefs.some(observationRef =>
          sameModulePath(observationRef, moduleRef))));
    if (!everyRequiredModuleObserved) {
      observedBindings.push(edge);
      continue;
    }
    const readObservation = moduleReads.find(observation =>
      bindingIdentity.sourceModuleRef !== null
      && observation.moduleRefs.some(observationRef =>
        sameModulePath(observationRef, bindingIdentity.sourceModuleRef)))
      ?? moduleReads.at(-1);
    if (readObservation === undefined) {
      observedBindings.push(edge);
      continue;
    }
    const followUpVerification = verifyBindingAgainstModuleFacts(
      nextEpisode.stepId,
      edge,
      moduleFacts,
      readObservation.moduleRef,
      readObservation.evidenceRefs,
      "follow_up",
    );
    if (!followUpVerification.verified && followUpFailure === null) {
      followUpFailure = followUpVerification;
    }
    observedBindings.push(
      followUpVerification.verified
        ? {
            ...edge,
            evidenceRefs: uniqueStrings([
              ...edge.evidenceRefs,
              ...followUpVerification.evidenceRefs,
            ]),
          }
        : updatedBindingEdge(edge, followUpVerification),
    );
  }
  const verificationFailed = (verification !== null && !verification.verified)
    || followUpFailure !== null;
  const targetReached = targetDeclarationReached(
    condition,
    observations,
    verifications,
  );
  return {
    episode: {
      ...nextEpisode,
      observedFacts: facts,
      observedBindings,
      // A real read replaces preset source-content truth, but still-unexecuted
      // obligations remain the legal advance candidates for later steps. A
      // failed follow-up stops the old chain by closing that obligation set.
      remainingObligations: verificationFailed
        ? []
        : nextEpisode.remainingObligations ?? [],
      localCandidateCursor: verificationFailed
        ? {
            pendingRelationRef: condition.relationRef,
            state: "closed" as const,
            evidenceRefs: readEvidenceRefs,
          }
        : nextEpisode.localCandidateCursor ?? {
            pendingRelationRef: condition.relationRef,
            state: "closed" as const,
            evidenceRefs: readEvidenceRefs,
          },
      currentRelation: currentRelationFromRealFacts(
        nextEpisode,
        condition,
        facts,
        observations,
        moduleFacts,
        verifications,
        readEvidenceRefs,
        executedStepId,
        verification,
      ),
      coverage: {
        coveredModules: uniqueStrings(observations.flatMap(observation =>
          observation.moduleRef === null ? [] : [observation.moduleRef]
        )),
        targetModuleReached: targetReached,
        ...(verificationFailed ? { note: "binding_verification_failed" } : {}),
      },
      evidenceRefs: readEvidenceRefs,
    },
    followUpFailure,
  };
}

interface MultiStepLedgerEntry {
  readonly stepId: string;
  readonly requestRef: string;
  readonly pendingRelationRef: string;
  readonly fromStepId: string | null;
  readonly action: TsJsUnifiedExecutionReceipt["action"];
  readonly optionSemantics: string;
  readonly candidateRef: string;
  readonly targetRef: string | null;
  readonly edgeRef: string | null;
  readonly receiptId: string;
  readonly actionRef: string;
  readonly outcome: "success" | "failed";
  readonly evidenceRefs: readonly string[];
  readonly observedFacts: readonly string[];
  readonly observedModuleRef: string | null;
  readonly bindingVerification: MultiStepBindingVerification | null;
  readonly candidateChoice: TsJsUnifiedCandidateChoice;
  readonly executionReceipt: TsJsUnifiedExecutionReceipt;
  readonly observedPostState: TsJsUnifiedObservedPostState;
  readonly nextStepId: string | null;
}

interface MultiStepPreviousExecution {
  readonly actionRef: string;
  readonly receiptRef: string;
  readonly origin: "model_execution";
  readonly fromStepId: string;
  readonly pendingRelationRef: string;
  readonly optionSemantics: "advance" | "observe";
  readonly targetRef: string;
  readonly outcome: "success";
  readonly evidenceRefs: readonly string[];
}

interface MultiStepReadObservation {
  readonly stepId: string;
  readonly kind: "module" | "computed_call_site";
  readonly moduleRef: string | null;
  readonly moduleRefs: readonly string[];
  readonly facts: readonly string[];
  readonly moduleFacts: readonly TsJsModuleFact[];
  readonly evidenceRefs: readonly string[];
}

interface MultiStepBindingVerification {
  readonly stepId: string;
  readonly edgeRef: string;
  readonly edgeKind: BindingEdge["edgeKind"];
  readonly sourceName: string;
  readonly targetName: string;
  readonly sourceModuleRef: string | null;
  readonly moduleSpecifierRaw: string | null;
  readonly observedModuleRef: string | null;
  readonly expectedBinding: RelationBindingIdentity;
  readonly expectedFacts: readonly string[];
  readonly matchedModuleFacts: readonly TsJsModuleFact[];
  readonly matchedFacts: readonly string[];
  readonly verified: boolean;
  readonly failureReason: string | null;
  readonly phase: "executed" | "follow_up";
  readonly evidenceRefs: readonly string[];
}

/**
 * Decision state for the single multi-step request. It carries the current
 * step plus the real execution ledger accumulated by the engine controller.
 */
interface MultiStepState {
  readonly stateRef: string;
  readonly requestId: string;
  readonly sampleId: string;
  /** Step ids already executed, in engine order; never sorted lexicographically. */
  readonly stepSequence: readonly string[];
  readonly context: StepContext;
  readonly ledger: readonly MultiStepLedgerEntry[];
  /** Real read evidence refs accumulated from executed advance/observe steps. */
  readonly readEvidenceRefs: readonly string[];
  /** Facts parsed from modules actually read by the executor. */
  readonly realFacts: readonly string[];
  /** Typed module facts parsed from modules actually read by the executor. */
  readonly realModuleFacts: readonly TsJsModuleFact[];
  readonly readObservations: readonly MultiStepReadObservation[];
  readonly bindingVerifications: readonly MultiStepBindingVerification[];
  readonly followUpFailures: readonly MultiStepBindingVerification[];
  readonly observeAdmissions: readonly TsJsInitialEvidenceRecord[];
  readonly computedObserveKind: "constant_computed_property_v1" | null;
  readonly terminal: boolean;
  readonly terminalKind:
    | "judge"
    | "control_return"
    | "control_defer"
    | "exhausted"
    | "binding_failed"
    | null;
  readonly terminalJudgement: TsJsUnifiedTerminalJudgement;
  readonly candidateGroupRef: string;
  readonly lastCandidateRef: string | null;
  readonly lastReceipt: TsJsUnifiedExecutionReceipt | null;
  readonly lastPostState: TsJsUnifiedObservedPostState | null;
  readonly nextStepId: string | null;
}

interface MultiStepReceiptPayload {
  readonly stepId: string;
  readonly candidateChoice: TsJsUnifiedCandidateChoice;
  readonly executionReceipt: TsJsUnifiedExecutionReceipt;
  readonly observedPostState: TsJsUnifiedObservedPostState;
  readonly nextStepId: string | null;
  /**
   * The previous-action reference the encoder actually consumed for this step
   * (`relationStepContext(...).action.previousActionRef`). It is the real
   * receipt actionRef of the previous executed step, or null for the start.
   */
  readonly previousActionRef: string | null;
}

type MultiStepAdapter = RecursiveGoalAdapter<
  DecisionGoal,
  MultiStepState,
  DecisionBindings,
  MultiStepDecisionEvidence,
  DecisionEffect,
  MultiStepReceiptPayload,
  null
>;

export interface TsJsStepSelectionCandidateVector {
  readonly candidateRef: string;
  readonly goalRef: string;
  readonly skillRef: string;
  readonly candidateKind: Candidate["candidateKind"];
  readonly optionSemantics: string;
  readonly targetRef: string | null;
  readonly edgeRef: string | null;
  readonly score: number;
  readonly vector: readonly number[];
  readonly missingMode: EncoderResult["missingMode"];
}

export interface TsJsStepSelectionCapture {
  readonly schema: "nnanything.tsjs.step-selection-capture.v1";
  readonly requestId: string;
  readonly sampleId: string;
  readonly stepId: string;
  readonly stateRef: string;
  readonly contextId: string;
  /** The actual StepContext consumed by the selection boundary. */
  readonly context: StepContext;
  readonly candidates: readonly TsJsStepSelectionCandidateVector[];
  readonly chosen: {
    readonly candidateRef: string;
    readonly skillRef: string;
    readonly score: number;
  };
  readonly package: {
    readonly packagePath: string;
    readonly packageRef: string;
    readonly modelId: string;
    readonly version: string;
    readonly route: { readonly domain: string; readonly decisionKind: string };
    readonly encoderVersion: string;
    readonly thresholdsPath: string;
    readonly missingModeTablePath: string;
  };
  readonly priorStep: {
    readonly stepId: string | null;
    readonly actionRef: string | null;
    readonly receiptRef: string | null;
    readonly postStateRef: string | null;
  } | null;
}

export type TsJsStepSelectionObserver = (capture: TsJsStepSelectionCapture) => void;

export interface TsJsUnifiedMultiStepDecisionRequest {
  readonly requestId: string;
  readonly packagePath: string;
  readonly episodes: readonly RelationStepEpisode[];
  readonly grantedEffects: readonly string[] | ReadonlySet<string>;
  readonly observe?: Readonly<{
    readonly kind: "constant_computed_property_v1";
    readonly readSet: TsJsComputedObserveReadSet;
  }>;
  /** Optional real executor. Without it advance/observe fail with a typed error. */
  readonly executor?: TsJsUnifiedStepExecutor;
  /**
   * Optional diagnostic observer invoked at the real selection boundary.
   * Default behavior is unchanged when absent.
   */
  readonly onStepSelection?: TsJsStepSelectionObserver;
  readonly limits?: {
    readonly maxTransitions?: number;
    readonly maxDepth?: number;
    readonly maxDerivedGoals?: number;
  };
}

export interface TsJsUnifiedStepSampleReceipt {
  readonly stepId: string;
  readonly optionSemantics: string;
  readonly targetRef: string | null;
  readonly postStepId: string | null;
  readonly actionRef: string | null;
  readonly receipt: {
    readonly receiptId: string;
    readonly receiptRef: string;
  } | null;
  readonly previousExecutionReceiptId: string | null;
  readonly outcome: "success" | "failed" | "unknown";
}

export interface TsJsUnifiedMultiStepStepResult {
  readonly stepId: string;
  readonly candidateChoice: TsJsUnifiedCandidateChoice;
  readonly executionReceipt: TsJsUnifiedExecutionReceipt;
  readonly observedPostState: TsJsUnifiedObservedPostState;
  readonly nextStepId: string | null;
  readonly previousActionRef: string | null;
}

export interface TsJsUnifiedMultiStepDecisionResult {
  readonly modelBinding: Readonly<{
    readonly packageRef: string;
    readonly modelId: string;
    readonly version: string;
    readonly route: Readonly<{ readonly domain: string; readonly decisionKind: string }>;
  }>;
  readonly recursiveGoal: RecursiveGoalResponse<
    DecisionGoal,
    MultiStepState,
    DecisionBindings,
    MultiStepDecisionEvidence,
    DecisionEffect,
    MultiStepReceiptPayload,
    null
  >;
  readonly sampleReceipt: {
    readonly sampleId: string;
    readonly steps: readonly TsJsUnifiedStepSampleReceipt[];
  };
  readonly steps: readonly TsJsUnifiedMultiStepStepResult[];
  readonly rootEvaluation: RootEvaluation;
  /** D.4 typed completion output, computed without gold access. */
  readonly rootCompletion: TsJsRootCompletion;
  /** B.6 admitted initial-evidence records; invalid candidates are dropped. */
  readonly admittedInitialEvidence: readonly TsJsInitialEvidenceRecord[];
  /** Explicit reasons a candidate initial-evidence record was not admitted. */
  readonly initialEvidenceInvalidReasons: readonly string[];
}

function multiStepDiagnostic(
  code: AdapterDiagnostic["code"],
  stage: AdapterDiagnostic["stage"],
  message: string,
  nativeCode: string | null = null,
): AdapterDiagnostic {
  return {
    diagnosticId: `${stage}:${code}:${nativeCode ?? ""}`,
    code,
    stage,
    sourceCategory: "tsjs_unified_recursive",
    message,
    nativeCode,
    refs: [],
  };
}

function multiStepAtomicFailure(
  runId: string,
  sourceResult: MultiStepReceiptPayload | null,
  diagnostic: AdapterDiagnostic,
): AtomicReceipt<MultiStepState, MultiStepDecisionEvidence, DecisionEffect, MultiStepReceiptPayload> {
  return {
    runId,
    executorInvoked: true,
    outcome: "failed",
    sourceResult: sourceResult === null ? null : { tag: RECEIPT_TAG, value: sourceResult },
    newState: null,
    evidence: [],
    executionErrors: [diagnostic],
    verificationErrors: [],
    effect: { knowledge: "none", confirmedEffects: [], receiptRef: null },
  };
}

function multiStepReadInput(
  requestId: string,
  state: MultiStepState,
  candidate: Candidate,
  action: "advance" | "observe",
  observeRequest?: TsJsUnifiedMultiStepDecisionRequest["observe"],
  observeBridge?: TsJsUnifiedObserveBridge,
): TsJsUnifiedStepReadInput {
  const context = state.context;
  const binding = candidate.edgeRef !== null
    ? context.bindingEdges.find(edge => edge.edgeRef === candidate.edgeRef) ?? null
    : null;
  const moduleRef = binding !== null && binding.sourceModule.state === "known"
    ? binding.sourceModule.value ?? null
    : null;
  const fromFile = binding !== null && binding.targetModule.state === "known"
    ? binding.targetModule.value ?? null
    : context.state.objectRefs.length > 0
      ? context.state.objectRefs[0]!
      : null;
  const observeObligation = candidate.targetRef === null
    ? undefined
    : (context.remainingObligations ?? []).find(obligation =>
        obligation.ref === candidate.targetRef);
  const targetArgument = observeObligation?.arguments.find(argument =>
    argument.name === "target");
  const selectedCallSiteRef = targetArgument?.type === "call_site"
    && typeof targetArgument.valueRef === "string"
    && targetArgument.valueRef.length > 0
    ? targetArgument.valueRef
    : null;
  const selectedCaller = action === "observe" && selectedCallSiteRef !== null
    && selectedCallSiteRef === context.currentRelation?.callSiteRef
    ? callerFileFromCallSiteRef(selectedCallSiteRef) : null;
  const observedCaller = selectedCaller !== null && safeReadSetRelativePath(selectedCaller) ? selectedCaller : null;
  const previousExecutionStepId = context.previousExecution?.state === "known"
    ? context.previousExecution.value?.fromStepId ?? null
    : null;
  const requestedDeclaration = context.goal.requestedDeclaration;
  const observe = action === "observe"
    && observeRequest?.kind === "constant_computed_property_v1"
    && observeBridge !== undefined
    && requestedDeclaration != null
    ? {
        kind: "constant_computed_property_v1" as const,
        sampleId: state.sampleId,
        targetRef: selectedCallSiteRef ?? "",
        previousExecutionStepId,
        requestedDeclaration,
        readSet: observeRequest.readSet,
        bridge: observeBridge,
      }
    : observedCaller !== null && selectedCallSiteRef !== null
      ? { kind: "call_site" as const, targetRef: selectedCallSiteRef }
      : undefined;
  return {
    requestId,
    stepId: context.stepId,
    action,
    candidateRef: candidate.candidateRef,
    targetRef: observe?.kind === "constant_computed_property_v1"
      ? observe.targetRef
      : candidate.targetRef,
    edgeRef: candidate.edgeRef,
    pendingRelationRef: context.localCandidateCursor?.pendingRelationRef ?? context.goal.targetRef,
    moduleRef: observe?.kind === "constant_computed_property_v1"
      ? observe.readSet.callerFile
      : moduleRef ?? observedCaller,
    specifier: binding?.moduleSpecifierRaw ?? null,
    fromFile: observe?.kind === "constant_computed_property_v1"
      ? observe.readSet.callerFile
      : observedCaller ?? fromFile,
    fromStepId: context.stepId,
    ...(observe === undefined ? {} : { observe }),
  };
}

function multiStepObserveBridge(input: {
  readonly requestId: string;
  readonly state: MultiStepState;
  readonly episode: RelationStepEpisode;
  readonly postStateRef: string;
}): TsJsUnifiedObserveBridge {
  return async (bridgeInput) => {
    const requestedDeclaration = input.state.context.goal.requestedDeclaration;
    const cursor = input.state.context.localCandidateCursor;
    if (requestedDeclaration == null || cursor === undefined) {
      return {
        kind: "rejected",
        reasons: ["computed observe requires requested declaration and local candidate cursor"],
      };
    }
    const projected = projectTsJsConstantComputedPropertyStepwiseRequest({
      sourceGroup: input.episode.sourceGroup,
      language: input.episode.language,
      semanticStratum: input.episode.semanticStratum,
      partition: input.episode.partition,
      derivationFamily: input.episode.derivationFamily,
      sampleId: input.state.sampleId,
      entryFile: input.episode.entryFile,
      request: {
        requestRef: input.requestId,
        requestedDeclaration,
        relationObligation: {
          requestRef: input.requestId,
          pendingRelationRef: bridgeInput.pendingRelationRef,
          callSiteRef: bridgeInput.callSiteRef,
          calleeName: input.episode.calleeName ?? null,
        },
      },
      stepId: bridgeInput.executedStepId,
      fromStepId: bridgeInput.previousExecutionStepId,
      candidateRef: bridgeInput.candidateRef,
      remainingObligations: input.episode.remainingObligations ?? [],
      localCandidateCursor: cursor,
      producerRequest: bridgeInput.producerRequest,
    }, bridgeInput.producerResult, bridgeInput.observation);
    if (projected.projection === null) {
      return { kind: "rejected", reasons: projected.reasons };
    }
    const admittedEvidence = constantComputedAdmissionRecords(
      projected.projection,
      input.postStateRef,
    );
    if (admittedEvidence.length !== 4) {
      return {
        kind: "rejected",
        reasons: ["computed observe admission did not produce four records"],
      };
    }
    return {
      kind: "admitted",
      projection: projected.projection,
      admittedEvidence,
    };
  };
}

function constantComputedAdmissionRecords(
  projection: TsJsUnifiedObserveProjection,
  stateRef: string,
): readonly TsJsInitialEvidenceRecord[] {
  const source = projection.producerSource;
  const raw = source.rawObservation;
  const selection = raw.selection;
  const edge = projection.observedBindings[0];
  if (edge === undefined) return [];
  const readRecords = constantComputedSourceReadAdmissionRecords(source, stateRef);
  if (readRecords.length !== 2) return [];
  return [
    ...readRecords,
    {
      id: selection.importDeclarationRef,
      stateRef,
      validity: "valid",
      payload: {
        kind: "import_binding_observation",
        edgeRef: edge.edgeRef,
        edgeKind: edge.edgeKind,
        fromNodeRef: edge.fromNodeRef,
        sourceName: edge.sourceName,
        targetName: edge.targetName,
        sourceModuleRef: selection.sourceModuleRef,
        targetModuleRef: selection.selectedModuleRef,
        moduleSpecifierRaw: edge.moduleSpecifierRaw,
        evidenceRefs: edge.evidenceRefs,
      },
    },
    {
      id: selection.selectedDeclarationRef,
      stateRef,
      validity: "valid",
      payload: {
        kind: "declaration_identity_observation",
        declarationRef: selection.selectedDeclarationRef,
        moduleRef: selection.selectedModuleRef,
        name: selection.selectedMemberName,
        role: "member",
        declarationKind: "function",
        evidenceRefs: projection.observedDeclarations[0]?.evidenceRefs ?? [],
      },
    },
  ];
}

function constantComputedSourceReadAdmissionRecords(
  source: TsJsConstantComputedPropertyProducerSourceBinding,
  stateRef: string,
): readonly TsJsInitialEvidenceRecord[] {
  const raw = source.rawObservation;
  const receipt = raw.sourceReadReceipt;
  const callerFile = callerFileFromCallSiteRef(source.callSiteRef);
  if (callerFile === null) return [];
  const expectedFiles = uniqueStrings([callerFile, raw.selection.sourceModuleFile]);
  if (
    expectedFiles.length !== 2
    || expectedFiles.some(file => !receipt.modules.some(module => module.file === file))
  ) {
    return [];
  }
  return expectedFiles.flatMap(file => {
    const module = receipt.modules.find(candidate => candidate.file === file);
    const resultRef = `${raw.sourceReadRef}:module:${file}`;
    if (module === undefined || !receipt.result.includes(resultRef)) return [];
    return [{
      id: resultRef,
      stateRef,
      validity: "valid" as const,
      payload: {
        kind: "source_read_receipt" as const,
        receiptId: receipt.receiptId,
        actionRef: receipt.actionRef,
        origin: receipt.origin,
        outcome: receipt.outcome,
        targetRef: receipt.targetRef,
        fromStepId: source.previousExecutionStepId,
        pendingRelationRef: source.pendingRelationRef,
        resultRefs: [resultRef],
        evidenceRefs: uniqueStrings([...receipt.evidenceRefs, resultRef]),
        requestRef: source.requestRef,
        stepId: source.executedStepId,
        callSiteRef: source.callSiteRef,
        requestedDeclarationRef: source.requestedDeclarationRef,
        requestedModuleRef: source.requestedModuleRef,
        modules: [module],
      },
    } satisfies TsJsInitialEvidenceRecord];
  });
}

function mergeComputedObserveProjection(
  episode: RelationStepEpisode,
  projection: TsJsUnifiedObserveProjection,
): RelationStepEpisode {
  return {
    ...episode,
    currentRelation: projection.currentRelation,
    observedBindings: projection.observedBindings,
    observedDeclarations: projection.observedDeclarations,
    observedLocalFacts: projection.observedLocalFacts,
    sourceContent: projection.sourceContent,
    coverage: projection.coverage,
    receipts: [
      ...(episode.receipts ?? []).filter(
        receipt => receipt.receiptId !== projection.receipt.receiptId,
      ),
      projection.receipt,
    ],
  };
}

function multiStepStartStepId(episodes: readonly RelationStepEpisode[]): string {
  const continuationEpisodes = episodes.filter(episode => episode.continuation !== undefined);
  if (continuationEpisodes.length > 0) {
    const predecessors = new Set(
      continuationEpisodes.map(episode => episode.continuation!.fromStepId),
    );
    const roots = episodes.filter(episode =>
      predecessors.has(episode.stepId)
      && (episode.continuation === undefined
        || episode.continuation.fromStepId === episode.stepId));
    if (roots.length !== 1) {
      throw new TypeError(
        `CONTINUATION_ENTRY_AMBIGUOUS: expected one start episode, found ${roots.length}`,
      );
    }
    if (!(roots[0]!.remainingObligations ?? []).some(obligation =>
      obligation.kind === "observe" || obligation.kind === "advance")) {
      throw new TypeError(
        `CONTINUATION_ENTRY_AMBIGUOUS: start episode ${roots[0]!.stepId} has no executable obligation`,
      );
    }
    if (continuationEpisodes.some(episode =>
      !episodes.some(candidate => candidate.stepId === episode.continuation!.fromStepId))) {
      throw new TypeError("CONTINUATION_ENTRY_AMBIGUOUS: continuation predecessor is missing");
    }
    return roots[0]!.stepId;
  }
  const all = new Set(episodes.map(episode => episode.stepId));
  for (const episode of episodes) {
    const previous = episode.previousExecution;
    const fromStepId = previous !== undefined
      && previous.state === "known"
      && previous.value !== null
      && previous.value !== undefined
      ? previous.value.fromStepId
      : null;
    if (fromStepId === null || fromStepId === undefined || !all.has(fromStepId)) {
      return episode.stepId;
    }
  }
  return episodes[0]!.stepId;
}

function multiStepPreviousValueRef(
  episode: RelationStepEpisode,
): PreviousExecutionProjection | null {
  const previous = episode.previousExecution;
  if (previous === undefined || previous.state !== "known") return null;
  return previous.value ?? null;
}

/**
 * Chooses the next episode from the real execution outcome. Matching uses the
 * executed action's fromStepId plus the executed edge/target module. It never
 * falls back to a lexicographic stepId sort.
 */
function multiStepResolveNextEpisode(
  currentStepId: string,
  optionSemantics: "advance" | "observe",
  executedEdgeRef: string | null,
  executedSourceModule: string | null,
  visited: ReadonlySet<string>,
  episodes: readonly RelationStepEpisode[],
): RelationStepEpisode | null {
  const explicitMatches = episodes.filter(episode => {
    if (episode.stepId === currentStepId || visited.has(episode.stepId)) return false;
    const previous = multiStepPreviousValueRef(episode);
    return previous !== null
      && previous.fromStepId === currentStepId
      && previous.optionSemantics === optionSemantics;
  });
  if (explicitMatches.length > 0) {
    const moduleMatch = explicitMatches.find(episode =>
      multiStepPreviousValueRef(episode)?.targetRef === executedSourceModule);
    if (moduleMatch !== undefined) return moduleMatch;
    const edgeMatch = explicitMatches.find(episode =>
      episode.observedBindings?.some(binding => binding.edgeRef === executedEdgeRef));
    if (edgeMatch !== undefined) return edgeMatch;
    if (explicitMatches.length === 1) return explicitMatches[0]!;
    throw new TypeError(
      `ambiguous next episode after step ${currentStepId}: ${explicitMatches.length} explicit candidates matched the executed edge/target`,
    );
  }
  const candidates = episodes.filter(episode => {
    if (episode.stepId === currentStepId || visited.has(episode.stepId)) return false;
    if (multiStepPreviousValueRef(episode) !== null) return false;
    // A next step without an explicit previousExecution is valid input: the
    // engine injects the actual receipt after this real execution.
    return nextStepCandidateMatches(episode, executedEdgeRef, executedSourceModule);
  });
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) {
    throw new TypeError(
      `ambiguous next episode after step ${currentStepId}: ${candidates.length} implicit candidates matched the executed edge/target`,
    );
  }
  return null;
}

function nextStepCandidateMatches(
  episode: RelationStepEpisode,
  executedEdgeRef: string | null,
  executedSourceModule: string | null,
): boolean {
  const bindings = episode.observedBindings ?? [];
  if (executedEdgeRef !== null
    && bindings.some(binding => binding.edgeRef === executedEdgeRef)) {
    return true;
  }
  if (executedSourceModule !== null) {
    if (relationStepContext(episode).state.objectRefs.includes(executedSourceModule)) {
      return true;
    }
    // The module read by the executed action becomes the current file of the
    // next step, so a binding that targets the executed module is a real match.
    if (bindings.some(binding =>
      binding.targetModule.state === "known"
      && binding.targetModule.value === executedSourceModule)) {
      return true;
    }
  }
  return false;
}

/**
 * Topology-only resolver for the new computed continuation path. The declared
 * link is the only selection key; visited/current-step exclusion is the
 * self-link boundary. This branch never falls back to implicit matching.
 */
function multiStepResolveContinuationEpisode(
  currentStepId: string,
  optionSemantics: "observe" | "advance",
  pendingRelationRef: string,
  callSiteRef: string | null,
  visited: ReadonlySet<string>,
  episodes: readonly RelationStepEpisode[],
): RelationStepEpisode | null {
  const matches = episodes.filter(episode => {
    if (episode.stepId === currentStepId || visited.has(episode.stepId)) return false;
    const continuation = episode.continuation;
    if (continuation === undefined) return false;
    return continuation.fromStepId === currentStepId
      && continuation.optionSemantics === optionSemantics
      && continuation.pendingRelationRef === pendingRelationRef
      && (continuation.callSiteRef === undefined || continuation.callSiteRef === callSiteRef);
  });
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new TypeError(
      `AMBIGUOUS_NEXT_EPISODE: ${matches.length} topology continuations matched step ${currentStepId}`,
    );
  }
  return null;
}

function hasPrefilledKnownPreviousExecution(
  episodes: readonly RelationStepEpisode[],
): boolean {
  return episodes.some(episode =>
    episode.continuation !== undefined
    && episode.previousExecution?.state === "known");
}

function hasPrefilledComputedObservation(
  episode: RelationStepEpisode,
): boolean {
  return (
    (episode.observedBindings?.length ?? 0) > 0
    || (episode.observedDeclarations?.length ?? 0) > 0
    || (episode.receipts?.length ?? 0) > 0
    || episode.currentRelation?.binding.state === "known"
    || episode.sourceContent?.state === "observed"
  );
}

function validateA1ContinuationRequest(episodes: readonly RelationStepEpisode[]): void {
  const hasContinuation = episodes.some(episode => episode.continuation !== undefined);
  if (!hasContinuation) return;
  if (hasPrefilledKnownPreviousExecution(episodes)) {
    throw new TypeError("PREFILLED_PREVIOUS_EXECUTION: continuation input cannot contain known execution");
  }
  const continuationEpisodes = episodes.filter(episode => episode.continuation !== undefined);
  if (continuationEpisodes.some(hasPrefilledComputedObservation)) {
    throw new TypeError("PREFILLED_OBSERVATION: continuation input cannot contain computed observation");
  }
}

function multiStepPreviousExecutionIncompatibility(
  nextEpisode: RelationStepEpisode,
  expected: {
    readonly requestId: string;
    readonly stepId: string;
    readonly pendingRelationRef: string;
    readonly optionSemantics: "advance" | "observe";
    readonly targetRef: string | null;
  },
): string | null {
  if (nextEpisode.requestId !== expected.requestId) {
    return `next episode ${nextEpisode.stepId} belongs to request ${nextEpisode.requestId}, not ${expected.requestId}`;
  }
  const previous = multiStepPreviousValueRef(nextEpisode);
  if (previous !== null) {
    if (previous.fromStepId !== expected.stepId) {
      return `next episode ${nextEpisode.stepId} previousExecution.fromStepId ${previous.fromStepId} must be ${expected.stepId}`;
    }
    if (previous.optionSemantics !== expected.optionSemantics) {
      return `next episode ${nextEpisode.stepId} previousExecution.optionSemantics ${previous.optionSemantics} must be ${expected.optionSemantics}`;
    }
    if (previous.pendingRelationRef !== expected.pendingRelationRef) {
      return `next episode ${nextEpisode.stepId} previousExecution.pendingRelationRef does not match the executed step`;
    }
    if (previous.targetRef !== expected.targetRef) {
      return `next episode ${nextEpisode.stepId} previousExecution.targetRef ${previous.targetRef} must be ${expected.targetRef}`;
    }
  }
  return null;
}

function multiStepObservedPreviousExecution(
  previous: MultiStepPreviousExecution,
): Observed<PreviousExecutionProjection | null> {
  return {
    state: "known",
    value: {
      actionRef: previous.actionRef,
      receiptRef: previous.receiptRef,
      origin: previous.origin,
      fromStepId: previous.fromStepId,
      pendingRelationRef: previous.pendingRelationRef,
      optionSemantics: previous.optionSemantics,
      targetRef: previous.targetRef,
      outcome: previous.outcome,
    },
    evidenceRefs: previous.evidenceRefs,
  };
}

function uniqueRefs(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((ref): ref is string => typeof ref === "string" && ref.length > 0))];
}

function receiptNumber(
  receipt: NonNullable<RelationStepEpisode["receipts"]>[number],
  field: "textLength" | "lineCount",
): number | undefined {
  const value = (receipt as unknown as Record<string, unknown>)[field];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function intersectRefs(...groups: readonly (readonly string[])[]): readonly string[] {
  if (groups.length === 0) return [];
  const first = groups[0] ?? [];
  const rest = groups.slice(1);
  const restSets = rest.map(group => new Set(group));
  return uniqueRefs(
    first.filter(ref => ref.length > 0 && restSets.every(set => set.has(ref))),
  );
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function lexicalReadRecord(input: {
  readonly stateRef: string;
  readonly receipt: TsJsLexicalProducerSourceBinding["rawObservation"]["callerReadReceipt"];
  readonly source: TsJsLexicalProducerSourceBinding;
}): TsJsInitialEvidenceRecord {
  const { receipt, source, stateRef } = input;
  return {
    id: receipt.receiptId,
    stateRef,
    validity: "valid",
    payload: {
      kind: "source_read_receipt",
      receiptId: receipt.receiptId,
      actionRef: receipt.actionRef,
      origin: receipt.origin,
      outcome: receipt.outcome,
      targetRef: receipt.targetRef,
      fromStepId: source.fromStepId,
      pendingRelationRef: source.pendingRelationRef,
      resultRefs: receipt.result,
      evidenceRefs: receipt.evidenceRefs,
      requestRef: source.requestRef,
      stepId: source.stepId,
      callSiteRef: source.callSiteRef,
      requestedDeclarationRef: source.requestedDeclarationRef,
      requestedModuleRef: source.requestedModuleRef,
      modules: receipt.modules,
    },
  };
}

function admittedLexicalProducerReadRecords(input: {
  readonly requestId: string;
  readonly episode: RelationStepEpisode;
  readonly stateRef: string;
  readonly receipt: NonNullable<RelationStepEpisode["receipts"]>[number];
  readonly source: TsJsLexicalProducerSourceBinding;
}): { readonly records: readonly TsJsInitialEvidenceRecord[]; readonly reasons: readonly string[] } {
  const { requestId, episode, stateRef, receipt, source } = input;
  const reasons: string[] = [];
  const raw = source.rawObservation;
  const callerReceipt = raw.callerReadReceipt;
  const sourceReceipt = raw.sourceModuleReadReceipt;
  const currentRelation = episode.currentRelation;
  const receiptResult = Array.isArray(receipt.result)
    ? receipt.result.filter((ref): ref is string => typeof ref === "string")
    : [];

  if (source.requestRef !== requestId || episode.requestId !== requestId) {
    reasons.push("lexical producer source request mismatch");
  }
  if (source.sampleId !== episode.sampleId) {
    reasons.push("lexical producer source sample mismatch");
  }
  if (source.stepId !== episode.stepId) {
    reasons.push("lexical producer source step mismatch");
  }
  if (source.fromStepId !== (receipt.fromStepId ?? null)) {
    reasons.push("lexical producer source predecessor mismatch");
  }
  if (
    source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (episode.requestedDeclaration?.moduleRef ?? null)
  ) {
    reasons.push("lexical producer source requested target mismatch");
  }
  if (
    source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== raw.callSiteRef
  ) {
    reasons.push("lexical producer source call-site mismatch");
  }
  if (
    source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
  ) {
    reasons.push("lexical producer source pending relation mismatch");
  }
  if (
    currentRelation?.binding.state !== "not_observed"
    || currentRelation.binding.reason !== "not_requested"
  ) {
    reasons.push("lexical currentRelation is not the preserved not_observed projection");
  }
  if (
    receipt.receiptId !== callerReceipt.receiptId
    || receipt.actionRef !== callerReceipt.actionRef
    || receipt.action !== callerReceipt.action
    || receipt.target !== callerReceipt.targetRef
    || receipt.origin !== callerReceipt.origin
    || receipt.outcome !== callerReceipt.outcome
    || !sameStringArray(receiptResult, callerReceipt.result)
    || !sameStringArray(receipt.evidenceRefs, callerReceipt.evidenceRefs)
  ) {
    reasons.push("lexical caller receipt mismatch");
  }
  if (
    callerReceipt.action !== "read_source"
    || callerReceipt.origin !== "source_observation"
    || callerReceipt.outcome !== "success"
    || callerReceipt.targetRef !== `module:${raw.callerFile}`
    || !sameStringArray(callerReceipt.modules.map(module => module.file), [raw.callerFile])
    || !sameStringArray(
      callerReceipt.result,
      [`source-read:${raw.callerFile}:module:${raw.callerFile}`],
    )
    || !callerReceipt.evidenceRefs.includes(callerReceipt.receiptId)
    || episode.sourceContent?.state !== "observed"
    || !sameStringArray(episode.sourceContent.resultRefs, callerReceipt.result)
    || !episode.sourceContent.evidenceRefs.includes(callerReceipt.receiptId)
  ) {
    reasons.push("lexical caller read is not observed");
  }

  const successfulFiles = successfulProducerFiles(source.producerRequest, source.coverage);
  if (
    !successfulFiles.includes(raw.callerFile)
    || source.coverage.scopeFilesFailed.some(entry => entry.file === raw.callerFile)
    || source.coverage.skipped.some(entry => entry.file === raw.callerFile)
    || source.coverage.parseErrorFiles.some(entry => entry.file === raw.callerFile)
    || source.coverage.truncated
  ) {
    reasons.push("lexical caller read coverage mismatch");
  }

  const records: TsJsInitialEvidenceRecord[] = [];
  if (reasons.length === 0) {
    records.push(lexicalReadRecord({
      stateRef,
      receipt: callerReceipt,
      source,
    }));
  }

  if (raw.bindingKind !== "import") {
    if (raw.bindingKind === "unresolved") {
      reasons.push("lexical source relationship is unresolved");
    } else {
      reasons.push(`lexical source relationship is ${raw.bindingKind}`);
    }
    return { records, reasons: uniqueRefs(reasons) };
  }

  if (
    raw.sourceName === null
    || raw.targetName === null
    || raw.moduleSpecifierRaw === null
    || raw.sourceModuleFile === null
    || raw.sourceModuleRef === null
    || raw.targetModuleRef === null
    || raw.importDeclarationRef === null
    || sourceReceipt === null
  ) {
    reasons.push("lexical import identity is incomplete");
    return { records, reasons: uniqueRefs(reasons) };
  }
  if (
    !successfulFiles.includes(raw.sourceModuleFile)
    || source.coverage.scopeFilesFailed.some(entry => entry.file === raw.sourceModuleFile)
    || source.coverage.skipped.some(entry => entry.file === raw.sourceModuleFile)
    || source.coverage.parseErrorFiles.some(entry => entry.file === raw.sourceModuleFile)
  ) {
    reasons.push("lexical source read coverage mismatch");
  }
  if (
    sourceReceipt.action !== "read_source"
    || sourceReceipt.origin !== "source_observation"
    || sourceReceipt.outcome !== "success"
    || sourceReceipt.targetRef !== raw.sourceModuleRef
    || !sameStringArray(
      sourceReceipt.modules.map(module => module.file),
      [raw.sourceModuleFile],
    )
    || !sameStringArray(
      sourceReceipt.result,
      [`source-read:${raw.sourceModuleFile}:module:${raw.sourceModuleFile}`],
    )
    || !sourceReceipt.evidenceRefs.includes(sourceReceipt.receiptId)
  ) {
    reasons.push("lexical source receipt mismatch");
  }
  if (
    source.sourceSymbols.length === 0
    || new Set(source.sourceSymbols.map(symbol => symbol.symbolId)).size
      !== source.sourceSymbols.length
    || source.sourceSymbols.some(symbol =>
      symbol.file !== raw.sourceModuleFile || symbol.name !== raw.sourceName)
  ) {
    reasons.push("lexical source symbols mismatch");
  }

  const edge = (episode.observedBindings ?? []).length === 1
    ? episode.observedBindings![0]!
    : null;
  if (
    edge === null
    || edge.edgeRef !== `edge:${raw.callSiteRef}:import`
    || edge.callSiteRef !== raw.callSiteRef
    || edge.fromNodeRef !== raw.callerModuleRef
    || edge.edgeKind !== "import"
    || edge.sourceName !== raw.sourceName
    || edge.targetName !== raw.targetName
    || edge.sourceModule.state !== "known"
    || edge.sourceModule.value !== raw.sourceModuleRef
    || edge.targetModule.state !== "known"
    || edge.targetModule.value !== raw.targetModuleRef
    || edge.moduleSpecifierRaw !== raw.moduleSpecifierRaw
    || edge.sourceContent.state !== "observed"
    || !sameStringArray(edge.sourceContent.resultRefs, [sourceReceipt.receiptId])
    || !sameStringArray(edge.evidenceRefs, raw.evidenceRefs)
    || !edge.evidenceRefs.includes(raw.importDeclarationRef)
  ) {
    reasons.push("lexical import edge mismatch");
  }

  const declarations = episode.observedDeclarations ?? [];
  if (source.sourceSymbols.length === 1) {
    const symbol = source.sourceSymbols[0]!;
    const topLevel = symbol.kind === "function"
      && symbol.declaredIn === "file"
      && symbol.lexicalScope.length === 0
      && symbol.ownerType === null
      && symbol.ownerKind === null;
    const expectedRef = topLevel
      ? `decl:${symbol.file}#top:${symbol.name}`
      : symbol.symbolId;
    const declaration = declarations.length === 1 ? declarations[0]! : null;
    if (
      declaration === null
      || declaration.declarationRef !== expectedRef
      || declaration.moduleRef !== raw.sourceModuleRef
      || declaration.name !== raw.sourceName
      || declaration.role !== "import"
      || declaration.kind !== symbol.kind
      || !declaration.evidenceRefs.includes(symbol.symbolId)
    ) {
      reasons.push("lexical declaration projection mismatch");
    }
  } else if (declarations.length !== 0) {
    reasons.push("ambiguous lexical symbols must not project a declaration");
  }

  if (reasons.length > 0) {
    return { records: [], reasons: uniqueRefs(reasons) };
  }
  if (edge === null || sourceReceipt === null || raw.importDeclarationRef === null) {
    return {
      records: [],
      reasons: ["lexical import evidence is incomplete"],
    };
  }
  records.push(lexicalReadRecord({
    stateRef,
    receipt: sourceReceipt,
    source,
  }));
  records.push({
    id: raw.importDeclarationRef,
    stateRef,
    validity: "valid",
    payload: {
      kind: "import_binding_observation",
      edgeRef: edge.edgeRef,
      edgeKind: edge.edgeKind,
      fromNodeRef: edge.fromNodeRef,
      sourceName: edge.sourceName,
      targetName: edge.targetName,
      sourceModuleRef: raw.sourceModuleRef,
      targetModuleRef: raw.targetModuleRef,
      moduleSpecifierRaw: raw.moduleSpecifierRaw,
      evidenceRefs: raw.evidenceRefs,
    },
  });
  return { records, reasons: [] };
}

function admittedProducerReadRecords(input: {
  readonly requestId: string;
  readonly episode: RelationStepEpisode;
  readonly stateRef: string;
  readonly receipt: NonNullable<RelationStepEpisode["receipts"]>[number];
  readonly source: TsJsProducerSourceBinding;
}): { readonly records: readonly TsJsInitialEvidenceRecord[]; readonly reasons: readonly string[] } {
  const { requestId, episode, stateRef, receipt, source } = input;
  if (source.kind === "nnanything.tsjs.producer-source.static-selected.v1") {
    return admittedStaticProducerReadRecords({
      requestId,
      episode,
      stateRef,
      receipt,
      source,
    });
  }
  if (source.kind === "nnanything.tsjs.target-mismatch-source.v1") {
    return admittedTargetMismatchProducerReadRecords({
      requestId,
      episode,
      stateRef,
      receipt,
      source,
    });
  }
  if (source.kind === "nnanything.tsjs.producer-source.lexical.v1") {
    return admittedLexicalProducerReadRecords({
      requestId,
      episode,
      stateRef,
      receipt,
      source,
    });
  }
  if (source.kind === "nnanything.tsjs.producer-source.constant-computed-property.v1") {
    return admittedConstantComputedProducerReadRecords({
      requestId,
      episode,
      stateRef,
      receipt,
      source,
    });
  }
  const reasons: string[] = [];
  const raw = source.rawObservation;
  const rawReceipt = raw.sourceReadReceipt;
  const currentRelation = episode.currentRelation;
  const currentBinding = currentRelation?.binding.state === "known"
    ? currentRelation.binding.value
    : null;
  const previous = episode.previousExecution?.state === "known"
    ? episode.previousExecution.value ?? null
    : null;
  const sourceReadRef = raw.sourceReadRef;
  const receiptResult = Array.isArray(receipt.result)
    ? receipt.result.filter((ref): ref is string => typeof ref === "string")
    : [];

  if (source.kind !== "nnanything.tsjs.producer-source.v1") {
    reasons.push("producer source kind mismatch");
  }
  if (source.requestRef !== requestId || episode.requestId !== requestId) {
    reasons.push("producer source request mismatch");
  }
  if (source.sampleId !== episode.sampleId) reasons.push("producer source sample mismatch");
  if (source.stepId !== episode.stepId) reasons.push("producer source step mismatch");
  if (source.fromStepId !== (receipt.fromStepId ?? null)) {
    reasons.push("producer source predecessor mismatch");
  }
  if (
    source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (episode.requestedDeclaration?.moduleRef ?? null)
  ) {
    reasons.push("producer source requested target mismatch");
  }
  if (
    source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== raw.callSiteRef
    || raw.binding.callSiteRef !== source.callSiteRef
  ) {
    reasons.push("producer source call-site mismatch");
  }
  if (
    source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
    || source.pendingRelationRef !== previous?.pendingRelationRef
  ) {
    reasons.push("producer source pending relation mismatch");
  }
  if (
    sourceReadRef.length === 0
    || rawReceipt.receiptId !== sourceReadRef
    || rawReceipt.actionRef !== receipt.actionRef
    || rawReceipt.action !== receipt.action
    || rawReceipt.origin !== receipt.origin
    || rawReceipt.outcome !== receipt.outcome
    || rawReceipt.targetRef !== receipt.target
    || !sameStringArray(receiptResult, rawReceipt.result)
    || !sameStringArray(receipt.evidenceRefs, rawReceipt.evidenceRefs)
  ) {
    reasons.push("producer source receipt mismatch");
  }
  if (
    !rawReceipt.evidenceRefs.includes(sourceReadRef)
    || !sameStringArray(
      Array.isArray(episode.sourceContent?.resultRefs)
        ? episode.sourceContent.resultRefs.filter((ref): ref is string => typeof ref === "string")
        : [],
      rawReceipt.result,
    )
    || episode.sourceContent?.state !== "observed"
    || !episode.sourceContent.evidenceRefs.includes(sourceReadRef)
  ) {
    reasons.push("producer source sourceContent mismatch");
  }
  if (
    raw.binding.bindingMode !== "dynamic"
    || raw.binding.resolution.status !== "dynamic"
    || raw.binding.resolution.reason !== "dynamic_undecidable"
    || raw.binding.declarationRefs.length !== 0
    || raw.binding.scopeRef !== null
    || !raw.binding.evidenceRefs.includes(sourceReadRef)
    || !raw.binding.resolution.evidenceRefs.includes(sourceReadRef)
  ) {
    reasons.push("producer source raw binding mismatch");
  }
  if (currentBinding === null || currentBinding === undefined) {
    reasons.push("producer source binding missing");
  } else if (
    currentBinding.symbolRef !== raw.binding.symbolRef
    || currentBinding.callSiteRef !== raw.binding.callSiteRef
    || currentBinding.role !== raw.binding.role
    || currentBinding.bindingMode !== raw.binding.bindingMode
    || currentBinding.declarationRefs.length !== 0
    || currentBinding.scopeRef !== null
    || !sameStringArray(currentBinding.evidenceRefs, raw.binding.evidenceRefs)
    || currentBinding.resolution.status !== "dynamic"
    || currentBinding.resolution.reason !== "dynamic_undecidable"
    || !sameStringArray(
      currentBinding.resolution.evidenceRefs,
      raw.binding.resolution.evidenceRefs,
    )
  ) {
    reasons.push("producer source binding mismatch");
  }
  const rawFacts = raw.facts;
  const projectedFacts = episode.observedLocalFacts ?? [];
  if (
    rawFacts.length !== 2
    || rawFacts.filter(fact => fact.role === "selector_candidate_table").length !== 1
    || rawFacts.filter(fact => fact.role === "runtime_selector_dependency").length !== 1
    || rawFacts.some(fact =>
      fact.state !== "known" || !fact.evidenceRefs.includes(sourceReadRef))
    || projectedFacts.length !== rawFacts.length
  ) {
    reasons.push("producer source role facts mismatch");
  } else {
    for (const [index, fact] of rawFacts.entries()) {
      const projected = projectedFacts[index];
      if (
        projected === undefined
        || projected.factRef !== fact.factRef
        || projected.role !== fact.role
        || projected.state !== fact.state
        || projected.value !== fact.value
        || !sameStringArray(projected.evidenceRefs, fact.evidenceRefs)
      ) {
        reasons.push(`producer source role fact ${index} mismatch`);
        break;
      }
    }
  }
  if (
    previous === null
    || previous.receiptRef !== rawReceipt.receiptId
    || previous.actionRef !== rawReceipt.actionRef
    || previous.origin !== rawReceipt.origin
    || previous.targetRef !== rawReceipt.targetRef
    || previous.fromStepId !== source.fromStepId
    || previous.pendingRelationRef !== source.pendingRelationRef
    || previous.outcome !== "success"
  ) {
    reasons.push("producer source previous execution mismatch");
  }
  const expectedModuleResultRefs = rawReceipt.modules.map(module =>
    `${sourceReadRef}:module:${module.file}`);
  if (
    rawReceipt.modules.some(module => module.textLength < 0 || module.lineCount < 0)
    || !sameStringArray(rawReceipt.result, expectedModuleResultRefs)
  ) {
    reasons.push("producer source modules mismatch");
  }
  if (reasons.length > 0) {
    return { records: [], reasons: uniqueRefs(reasons) };
  }
  return {
    records: [{
      id: sourceReadRef,
      stateRef,
      validity: "valid",
      payload: {
        kind: "source_read_receipt",
        receiptId: rawReceipt.receiptId,
        actionRef: rawReceipt.actionRef,
        origin: rawReceipt.origin,
        outcome: rawReceipt.outcome,
        targetRef: rawReceipt.targetRef,
        fromStepId: source.fromStepId,
        pendingRelationRef: source.pendingRelationRef,
        resultRefs: rawReceipt.result,
        evidenceRefs: rawReceipt.evidenceRefs,
        requestRef: source.requestRef,
        stepId: source.stepId,
        callSiteRef: source.callSiteRef,
        requestedDeclarationRef: source.requestedDeclarationRef,
        requestedModuleRef: source.requestedModuleRef,
        modules: rawReceipt.modules,
      },
    }],
    reasons: [],
  };
}

function admittedConstantComputedProducerReadRecords(input: {
  readonly requestId: string;
  readonly episode: RelationStepEpisode;
  readonly stateRef: string;
  readonly receipt: NonNullable<RelationStepEpisode["receipts"]>[number];
  readonly source: TsJsConstantComputedPropertyProducerSourceBinding;
}): { readonly records: readonly TsJsInitialEvidenceRecord[]; readonly reasons: readonly string[] } {
  const { requestId, episode, stateRef, receipt, source } = input;
  const reasons: string[] = [];
  const raw = source.rawObservation;
  const rawReceipt = raw.sourceReadReceipt;
  const currentRelation = episode.currentRelation;
  const currentBinding = currentRelation?.binding.state === "known"
    ? currentRelation.binding.value
    : null;
  const previous = episode.previousExecution?.state === "known"
    ? episode.previousExecution.value ?? null
    : null;
  const sourceReadRef = raw.sourceReadRef;
  const receiptResult = Array.isArray(receipt.result)
    ? receipt.result.filter((ref): ref is string => typeof ref === "string")
    : [];

  if (source.requestRef !== requestId || episode.requestId !== requestId) {
    reasons.push("constant producer source request mismatch");
  }
  if (source.sampleId !== episode.sampleId) {
    reasons.push("constant producer source sample mismatch");
  }
  if (source.executedStepId !== episode.stepId) {
    reasons.push("constant producer source step mismatch");
  }
  if (source.previousExecutionStepId !== (receipt.fromStepId ?? null)) {
    reasons.push("constant producer source predecessor mismatch");
  }
  if (
    source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (episode.requestedDeclaration?.moduleRef ?? null)
  ) {
    reasons.push("constant producer source requested target mismatch");
  }
  if (
    source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== raw.callSiteRef
    || raw.binding.callSiteRef !== source.callSiteRef
  ) {
    reasons.push("constant producer source call-site mismatch");
  }
  if (
    source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
    || source.pendingRelationRef !== previous?.pendingRelationRef
  ) {
    reasons.push("constant producer source pending relation mismatch");
  }
  if (
    sourceReadRef.length === 0
    || rawReceipt.receiptId !== sourceReadRef
    || rawReceipt.actionRef !== receipt.actionRef
    || rawReceipt.action !== receipt.action
    || rawReceipt.origin !== receipt.origin
    || rawReceipt.outcome !== receipt.outcome
    || rawReceipt.targetRef !== receipt.target
    || !sameStringArray(receiptResult, rawReceipt.result)
    || !sameStringArray(receipt.evidenceRefs, rawReceipt.evidenceRefs)
  ) {
    reasons.push("constant producer source receipt mismatch");
  }
  if (
    !rawReceipt.evidenceRefs.includes(sourceReadRef)
    || !sameStringArray(
      Array.isArray(episode.sourceContent?.resultRefs)
        ? episode.sourceContent.resultRefs.filter((ref): ref is string => typeof ref === "string")
        : [],
      rawReceipt.result,
    )
    || episode.sourceContent?.state !== "observed"
    || !episode.sourceContent.evidenceRefs.includes(sourceReadRef)
  ) {
    reasons.push("constant producer source sourceContent mismatch");
  }

  const selection = raw.selection;
  const selectedMember = raw.callableTable.members.find(
    member => member.initializerRef === selection.selectedMemberRef,
  );
  if (
    selectedMember === undefined
    || selectedMember.name !== selection.selectedMemberName
    || selectedMember.callableIdentity !== null
  ) {
    reasons.push("constant producer selected member mismatch");
  }
  if (
    raw.binding.bindingMode !== "bound"
    || raw.binding.resolution.status !== "resolved"
    || raw.binding.resolution.declarationRef !== selection.selectedDeclarationRef
    || raw.binding.resolution.moduleRef !== selection.selectedModuleRef
    || raw.binding.declarationRefs.length !== 1
    || raw.binding.declarationRefs[0] !== selection.selectedDeclarationRef
    || raw.binding.scopeRef !== null
    || !raw.binding.evidenceRefs.includes(sourceReadRef)
    || !raw.binding.resolution.evidenceRefs.includes(sourceReadRef)
  ) {
    reasons.push("constant producer raw binding mismatch");
  }
  const selectedDeclaration = currentBinding?.declarationRefs.find(
    declaration => declaration.declarationRef === selection.selectedDeclarationRef,
  );
  if (
    currentBinding === null
    || currentBinding === undefined
    || selectedDeclaration === undefined
    || selectedDeclaration.moduleRef !== selection.selectedModuleRef
    || selectedDeclaration.name !== selection.selectedMemberName
    || selectedDeclaration.role !== "member"
    || selectedDeclaration.kind !== "function"
    || currentBinding.symbolRef !== raw.binding.symbolRef
    || currentBinding.callSiteRef !== raw.binding.callSiteRef
    || currentBinding.role !== raw.binding.role
    || currentBinding.bindingMode !== "bound"
    || currentBinding.declarationRefs.length !== 1
    || currentBinding.scopeRef !== null
    || !sameStringArray(currentBinding.evidenceRefs, raw.binding.evidenceRefs)
    || currentBinding.resolution.status !== "resolved"
    || currentBinding.resolution.declarationRef !== raw.binding.resolution.declarationRef
    || currentBinding.resolution.moduleRef !== selection.selectedModuleRef
    || !sameStringArray(
      currentBinding.resolution.evidenceRefs,
      raw.binding.resolution.evidenceRefs,
    )
  ) {
    reasons.push("constant producer source binding mismatch");
  }

  const rawFacts = raw.facts;
  const projectedFacts = episode.observedLocalFacts ?? [];
  if (
    rawFacts.length !== 2
    || rawFacts.filter(fact => fact.role === "selector_candidate_table").length !== 1
    || rawFacts.filter(fact => fact.role === "static_selected_member").length !== 1
    || rawFacts.some(fact =>
      fact.state !== "known" || !fact.evidenceRefs.includes(sourceReadRef))
    || projectedFacts.length !== rawFacts.length
  ) {
    reasons.push("constant producer source role facts mismatch");
  } else {
    for (const [index, fact] of rawFacts.entries()) {
      const projected = projectedFacts[index];
      if (
        projected === undefined
        || projected.factRef !== fact.factRef
        || projected.role !== fact.role
        || projected.state !== fact.state
        || projected.value !== fact.value
        || !sameStringArray(projected.evidenceRefs, fact.evidenceRefs)
      ) {
        reasons.push(`constant producer source role fact ${index} mismatch`);
        break;
      }
    }
  }
  if (
    previous === null
    || previous === undefined
    || previous.receiptRef !== rawReceipt.receiptId
    || previous.actionRef !== rawReceipt.actionRef
    || previous.origin !== rawReceipt.origin
    || previous.targetRef !== rawReceipt.targetRef
    || previous.fromStepId !== source.previousExecutionStepId
    || previous.pendingRelationRef !== source.pendingRelationRef
    || previous.outcome !== "success"
  ) {
    reasons.push("constant producer source previous execution mismatch");
  }
  const expectedModuleResultRefs = rawReceipt.modules.map(module =>
    `${sourceReadRef}:module:${module.file}`);
  const successfulFiles = successfulProducerFiles(source.producerRequest, source.coverage);
  if (
    rawReceipt.modules.some(module => module.textLength < 0 || module.lineCount < 0)
    || !sameStringArray(rawReceipt.result, expectedModuleResultRefs)
    || rawReceipt.modules.some(module => !successfulFiles.includes(module.file))
  ) {
    reasons.push("constant producer source modules mismatch");
  }
  if (reasons.length > 0) {
    return { records: [], reasons: uniqueRefs(reasons) };
  }
  return {
    records: [
      ...constantComputedSourceReadAdmissionRecords(source, stateRef),
      {
        id: selection.importDeclarationRef,
        stateRef,
        validity: "valid",
        payload: {
          kind: "import_binding_observation",
          edgeRef: `edge:${raw.callSiteRef}:constant-computed-import`,
          edgeKind: "import",
          fromNodeRef: null,
          sourceName: selection.selectedMemberName,
          targetName: selection.selectedMemberName,
          sourceModuleRef: selection.sourceModuleRef,
          targetModuleRef: selection.selectedModuleRef,
          moduleSpecifierRaw: null,
          evidenceRefs: [
            sourceReadRef,
            selection.importDeclarationRef,
            selection.selectedMemberRef,
          ],
        },
      },
      {
        id: selection.selectedDeclarationRef,
        stateRef,
        validity: "valid",
        payload: {
          kind: "declaration_identity_observation",
          declarationRef: selection.selectedDeclarationRef,
          moduleRef: selection.selectedModuleRef,
          name: selection.selectedMemberName,
          role: "member",
          declarationKind: "function",
          evidenceRefs: [
            sourceReadRef,
            selection.selectedMemberRef,
            selection.importDeclarationRef,
          ],
        },
      },
    ],
    reasons: [],
  };
}

function admittedStaticProducerReadRecords(input: {
  readonly requestId: string;
  readonly episode: RelationStepEpisode;
  readonly stateRef: string;
  readonly receipt: NonNullable<RelationStepEpisode["receipts"]>[number];
  readonly source: TsJsStaticProducerSourceBinding;
}): { readonly records: readonly TsJsInitialEvidenceRecord[]; readonly reasons: readonly string[] } {
  const { requestId, episode, stateRef, receipt, source } = input;
  const reasons: string[] = [];
  const raw = source.rawObservation;
  const rawReceipt = raw.sourceReadReceipt;
  const currentRelation = episode.currentRelation;
  const currentBinding = currentRelation?.binding.state === "known"
    ? currentRelation.binding.value
    : null;
  const previous = episode.previousExecution?.state === "known"
    ? episode.previousExecution.value ?? null
    : null;
  const sourceReadRef = raw.sourceReadRef;
  const receiptResult = Array.isArray(receipt.result)
    ? receipt.result.filter((ref): ref is string => typeof ref === "string")
    : [];

  if (source.requestRef !== requestId || episode.requestId !== requestId) {
    reasons.push("static producer source request mismatch");
  }
  if (source.sampleId !== episode.sampleId) {
    reasons.push("static producer source sample mismatch");
  }
  if (source.stepId !== episode.stepId) {
    reasons.push("static producer source step mismatch");
  }
  if (source.fromStepId !== (receipt.fromStepId ?? null)) {
    reasons.push("static producer source predecessor mismatch");
  }
  if (
    source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (episode.requestedDeclaration?.moduleRef ?? null)
  ) {
    reasons.push("static producer source requested target mismatch");
  }
  if (
    source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== raw.callSiteRef
    || raw.binding.callSiteRef !== source.callSiteRef
  ) {
    reasons.push("static producer source call-site mismatch");
  }
  if (
    source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
    || source.pendingRelationRef !== previous?.pendingRelationRef
  ) {
    reasons.push("static producer source pending relation mismatch");
  }
  if (
    sourceReadRef.length === 0
    || rawReceipt.receiptId !== sourceReadRef
    || rawReceipt.actionRef !== receipt.actionRef
    || rawReceipt.action !== receipt.action
    || rawReceipt.origin !== receipt.origin
    || rawReceipt.outcome !== receipt.outcome
    || rawReceipt.targetRef !== receipt.target
    || !sameStringArray(receiptResult, rawReceipt.result)
    || !sameStringArray(receipt.evidenceRefs, rawReceipt.evidenceRefs)
  ) {
    reasons.push("static producer source receipt mismatch");
  }
  if (
    !rawReceipt.evidenceRefs.includes(sourceReadRef)
    || !sameStringArray(
      Array.isArray(episode.sourceContent?.resultRefs)
        ? episode.sourceContent.resultRefs.filter((ref): ref is string => typeof ref === "string")
        : [],
      rawReceipt.result,
    )
    || episode.sourceContent?.state !== "observed"
    || !episode.sourceContent.evidenceRefs.includes(sourceReadRef)
  ) {
    reasons.push("static producer source sourceContent mismatch");
  }

  const selectedMember = raw.callableTable.members.find(
    member => member.initializerRef === raw.selection.selectedMemberRef,
  );
  const selectedIdentity = selectedMember?.callableIdentity ?? null;
  if (
    selectedMember === undefined
    || selectedMember.name !== raw.selection.selectedMemberName
    || selectedIdentity === null
    || !isTsJsCallableIdentityExact(selectedIdentity, selectedMember.initializerRef)
    || selectedIdentity.declarationRef !== raw.selection.selectedDeclarationRef
    || selectedIdentity.moduleRef !== raw.selection.selectedModuleRef
  ) {
    reasons.push("static producer selected identity mismatch");
  }
  if (
    raw.binding.bindingMode !== "bound"
    || raw.binding.resolution.status !== "resolved"
    || raw.binding.resolution.declarationRef !== raw.selection.selectedDeclarationRef
    || raw.binding.resolution.moduleRef !== raw.selection.selectedModuleRef
    || raw.binding.declarationRefs.length !== 1
    || raw.binding.declarationRefs[0] !== raw.selection.selectedDeclarationRef
    || raw.binding.scopeRef !== null
    || !raw.binding.evidenceRefs.includes(sourceReadRef)
    || !raw.binding.resolution.evidenceRefs.includes(sourceReadRef)
  ) {
    reasons.push("static producer raw binding mismatch");
  }
  const selectedDeclaration = currentBinding?.declarationRefs.find(
    declaration => declaration.declarationRef === raw.selection.selectedDeclarationRef,
  );
  if (
    currentBinding === null
    || currentBinding === undefined
    || selectedDeclaration === undefined
    || selectedDeclaration.moduleRef !== `module:${raw.selection.selectedModuleRef}`
    || selectedDeclaration.name !== raw.selection.selectedMemberName
    || selectedDeclaration.role !== "member"
    || selectedDeclaration.kind !== "function"
    || currentBinding.symbolRef !== raw.binding.symbolRef
    || currentBinding.callSiteRef !== raw.binding.callSiteRef
    || currentBinding.role !== raw.binding.role
    || currentBinding.bindingMode !== "bound"
    || currentBinding.declarationRefs.length !== 1
    || currentBinding.scopeRef !== null
    || !sameStringArray(currentBinding.evidenceRefs, raw.binding.evidenceRefs)
    || currentBinding.resolution.status !== "resolved"
    || currentBinding.resolution.declarationRef !== raw.binding.resolution.declarationRef
    || currentBinding.resolution.moduleRef !== selectedDeclaration.moduleRef
    || !sameStringArray(
      currentBinding.resolution.evidenceRefs,
      raw.binding.resolution.evidenceRefs,
    )
  ) {
    reasons.push("static producer source binding mismatch");
  }

  const rawFacts = raw.facts;
  const projectedFacts = episode.observedLocalFacts ?? [];
  if (
    rawFacts.length !== 2
    || rawFacts.filter(fact => fact.role === "selector_candidate_table").length !== 1
    || rawFacts.filter(fact => fact.role === "static_selected_member").length !== 1
    || rawFacts.some(fact =>
      fact.state !== "known" || !fact.evidenceRefs.includes(sourceReadRef))
    || projectedFacts.length !== rawFacts.length
  ) {
    reasons.push("static producer source role facts mismatch");
  } else {
    for (const [index, fact] of rawFacts.entries()) {
      const projected = projectedFacts[index];
      if (
        projected === undefined
        || projected.factRef !== fact.factRef
        || projected.role !== fact.role
        || projected.state !== fact.state
        || projected.value !== fact.value
        || !sameStringArray(projected.evidenceRefs, fact.evidenceRefs)
      ) {
        reasons.push(`static producer source role fact ${index} mismatch`);
        break;
      }
    }
  }
  if (
    previous === null
    || previous === undefined
    || previous.receiptRef !== rawReceipt.receiptId
    || previous.actionRef !== rawReceipt.actionRef
    || previous.origin !== rawReceipt.origin
    || previous.targetRef !== rawReceipt.targetRef
    || previous.fromStepId !== source.fromStepId
    || previous.pendingRelationRef !== source.pendingRelationRef
    || previous.outcome !== "success"
  ) {
    reasons.push("static producer source previous execution mismatch");
  }
  const expectedModuleResultRefs = rawReceipt.modules.map(module =>
    `${sourceReadRef}:module:${module.file}`);
  if (
    rawReceipt.modules.some(module => module.textLength < 0 || module.lineCount < 0)
    || !sameStringArray(rawReceipt.result, expectedModuleResultRefs)
  ) {
    reasons.push("static producer source modules mismatch");
  }
  const successfulFiles = successfulProducerFiles(source.producerRequest, source.coverage);
  if (rawReceipt.modules.some(module => !successfulFiles.includes(module.file))) {
    reasons.push("static producer source read set mismatch");
  }
  if (reasons.length > 0) {
    return { records: [], reasons: uniqueRefs(reasons) };
  }
  return {
    records: [{
      id: sourceReadRef,
      stateRef,
      validity: "valid",
      payload: {
        kind: "source_read_receipt",
        receiptId: rawReceipt.receiptId,
        actionRef: rawReceipt.actionRef,
        origin: rawReceipt.origin,
        outcome: rawReceipt.outcome,
        targetRef: rawReceipt.targetRef,
        fromStepId: source.fromStepId,
        pendingRelationRef: source.pendingRelationRef,
        resultRefs: rawReceipt.result,
        evidenceRefs: rawReceipt.evidenceRefs,
        requestRef: source.requestRef,
        stepId: source.stepId,
        callSiteRef: source.callSiteRef,
        requestedDeclarationRef: source.requestedDeclarationRef,
        requestedModuleRef: source.requestedModuleRef,
        modules: rawReceipt.modules,
      },
    }],
    reasons: [],
  };
}

/** Admits the three read records for the target-mismatch corpus producer source. */
function admittedTargetMismatchProducerReadRecords(input: {
  readonly requestId: string;
  readonly episode: RelationStepEpisode;
  readonly stateRef: string;
  readonly receipt: NonNullable<RelationStepEpisode["receipts"]>[number];
  readonly source: TsJsTargetMismatchProducerSourceBinding;
}): { readonly records: readonly TsJsInitialEvidenceRecord[]; readonly reasons: readonly string[] } {
  const { requestId, episode, stateRef, receipt, source } = input;
  const reasons: string[] = [];
  const raw = source.rawObservation;
  const currentRelation = episode.currentRelation;
  if (source.requestRef !== requestId || episode.requestId !== requestId) {
    reasons.push("target-mismatch producer source request mismatch");
  }
  if (source.sampleId !== episode.sampleId) {
    reasons.push("target-mismatch producer source sample mismatch");
  }
  if (source.stepId !== episode.stepId) {
    reasons.push("target-mismatch producer source step mismatch");
  }
  if (source.fromStepId !== (receipt.fromStepId ?? null)) {
    reasons.push("target-mismatch producer source predecessor mismatch");
  }
  if (
    source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (episode.requestedDeclaration?.moduleRef ?? null)
  ) {
    reasons.push("target-mismatch producer source requested target mismatch");
  }
  if (
    source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== raw.callSiteRef
  ) {
    reasons.push("target-mismatch producer source call-site mismatch");
  }
  if (
    source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
  ) {
    reasons.push("target-mismatch producer source pending relation mismatch");
  }
  const receipts = raw.sourceReadReceipts;
  if (receipts.length !== 3) {
    reasons.push("target-mismatch producer source requires three source reads");
  }
  const targetReceipt = receipts[2];
  if (
    targetReceipt === undefined
    || targetReceipt.receiptId !== receipt.receiptId
    || targetReceipt.actionRef !== receipt.actionRef
    || targetReceipt.outcome !== receipt.outcome
    || targetReceipt.targetRef !== receipt.target
  ) {
    reasons.push("target-mismatch producer source receipt mismatch");
  }
  const boundReceipt = receipts[1];
  if (
    boundReceipt === undefined
    || !sameModulePath(boundReceipt.modules[0]?.file ?? null, raw.boundDeclaration.moduleRef)
  ) {
    reasons.push("target-mismatch bound read does not back the bound declaration module");
  }
  if (reasons.length > 0) {
    return { records: [], reasons: uniqueRefs(reasons) };
  }
  const records = receipts.map(read => ({
    id: read.receiptId,
    stateRef,
    validity: "valid" as const,
    payload: {
      kind: "source_read_receipt" as const,
      receiptId: read.receiptId,
      actionRef: read.actionRef,
      origin: read.origin,
      outcome: read.outcome,
      targetRef: read.targetRef,
      fromStepId: read.fromStepId,
      pendingRelationRef: read.pendingRelationRef,
      resultRefs: read.result,
      evidenceRefs: read.evidenceRefs,
      requestRef: source.requestRef,
      stepId: source.stepId,
      callSiteRef: source.callSiteRef,
      requestedDeclarationRef: source.requestedDeclarationRef,
      requestedModuleRef: source.requestedModuleRef,
      modules: read.modules,
    },
  }));
  return { records, reasons: [] };
}

/**
 * Admits the B.6 read record for one admitted source read receipt. The read
 * ref must resolve through the typed read identities (receipt, previous
 * execution, binding/resolution, and observed source content where present).
 * A receipt-shaped assertion that only carries an `ev:` string is rejected.
 */
function admittedReadRecords(
  episode: RelationStepEpisode,
  stateRef: string,
  receipt: NonNullable<RelationStepEpisode["receipts"]>[number],
  requestId: string,
): { readonly records: readonly TsJsInitialEvidenceRecord[]; readonly reasons: readonly string[] } {
  const reject = (reason: string) => ({ records: [] as const, reasons: [reason] });
  if (receipt.action !== "read_source") return reject("source read receipt action mismatch");
  if (receipt.outcome !== "success") return reject("source read receipt outcome not success");
  if (receipt.origin !== "source_observation") {
    return reject("source read receipt origin not source_observation");
  }
  const receiptId = nonEmptyString(receipt.receiptId);
  const actionRef = nonEmptyString(receipt.actionRef);
  const targetRef = nonEmptyString(receipt.target);
  if (receiptId === null) return reject("source read receipt missing receiptId");
  if (actionRef === null) return reject("source read receipt missing actionRef");
  if (targetRef === null) return reject("source read receipt missing targetRef");
  if (receipt.producerSource !== undefined) {
    return admittedProducerReadRecords({
      requestId,
      episode,
      stateRef,
      receipt,
      source: receipt.producerSource,
    });
  }

  const reasons: string[] = [];
  const receiptPendingRelationRef = nonEmptyString(receipt.pendingRelationRef);
  const episodePendingRelationRef = nonEmptyString(episode.pendingRelationRef);
  if (receiptPendingRelationRef === null) {
    reasons.push("source read receipt missing pendingRelationRef");
  } else if (
    episodePendingRelationRef !== null
    && receiptPendingRelationRef !== episodePendingRelationRef
  ) {
    reasons.push("source read receipt pendingRelationRef mismatch");
  }
  const fromStepId = receipt.fromStepId === undefined ? null : receipt.fromStepId;
  const previous = episode.previousExecution?.state === "known"
    ? episode.previousExecution.value ?? null
    : null;
  if (previous === null) {
    return reject("source read receipt requires typed previous execution identity");
  }
  if (nonEmptyString(previous.receiptRef) !== receiptId) {
    reasons.push("source read receiptId does not match previous execution");
  }
  if (nonEmptyString(previous.actionRef) !== actionRef) {
    reasons.push("source read actionRef does not match previous execution");
  }
  if (nonEmptyString(previous.targetRef) !== targetRef) {
    reasons.push("source read targetRef does not match previous execution");
  }
  if ((previous.fromStepId ?? null) !== fromStepId) {
    reasons.push("source read fromStepId does not match previous execution");
  }
  if (
    receiptPendingRelationRef !== null
    && previous.pendingRelationRef !== null
    && previous.pendingRelationRef !== receiptPendingRelationRef
  ) {
    reasons.push("source read pendingRelationRef does not match previous execution");
  }
  if (previous.outcome !== "success") {
    reasons.push("source read previous execution outcome not success");
  }

  const receiptResultRefs = Array.isArray(receipt.result)
    ? receipt.result.filter((ref): ref is string => typeof ref === "string" && ref.startsWith("ev:"))
    : [];
  const binding = episode.currentRelation?.binding.state === "known"
    ? episode.currentRelation.binding.value ?? null
    : null;
  const bindingRefs = [
    ...(binding?.evidenceRefs ?? []),
    ...(binding !== null && binding.resolution.status !== "unresolved"
      ? binding.resolution.evidenceRefs
      : []),
  ];
  const membershipGroups: readonly (readonly string[])[] = [
    receipt.evidenceRefs,
    receiptResultRefs,
    bindingRefs,
    ...(episode.previousExecution?.evidenceRefs === undefined
      ? []
      : [episode.previousExecution.evidenceRefs]),
    ...(episode.sourceContent?.state === "observed"
      ? [episode.sourceContent.evidenceRefs]
      : []),
  ];
  const readRefs = intersectRefs(...membershipGroups);
  if (readRefs.length === 0) reasons.push("source read evidence membership missing");
  if (reasons.length > 0 || receiptPendingRelationRef === null) {
    return { records: [], reasons: uniqueRefs(reasons) };
  }

  const textLength = receiptNumber(receipt, "textLength");
  const lineCount = receiptNumber(receipt, "lineCount");
  const records = readRefs.map(ref => ({
    id: ref,
    stateRef,
    validity: "valid" as const,
    payload: {
      kind: "source_read_receipt" as const,
      receiptId,
      actionRef,
      origin: "source_observation" as const,
      outcome: "success" as const,
      targetRef,
      fromStepId,
      pendingRelationRef: receiptPendingRelationRef,
      resultRefs: uniqueRefs(receiptResultRefs),
      evidenceRefs: uniqueRefs(receipt.evidenceRefs),
      ...(textLength === undefined ? {} : { textLength }),
      ...(lineCount === undefined ? {} : { lineCount }),
    },
  }));
  return { records, reasons: [] };
}

function admittedImportRecord(
  episode: RelationStepEpisode,
  stateRef: string,
  binding: NonNullable<RelationStepEpisode["observedBindings"]>[number],
): { readonly record: TsJsInitialEvidenceRecord | null; readonly reason: string | null } {
  if (binding.edgeKind !== "import") return { record: null, reason: "not an import edge" };
  if (binding.sourceModule.state !== "known" || binding.targetModule.state !== "known") {
    return { record: null, reason: "import module is not known" };
  }
  const sourceModuleRef = binding.sourceModule.value;
  const targetModuleRef = binding.targetModule.value;
  if (
    typeof sourceModuleRef !== "string"
    || typeof targetModuleRef !== "string"
  ) return { record: null, reason: "import module ref is missing" };
  if (
    binding.edgeRef.length === 0
    || binding.sourceName.length === 0
    || binding.targetName.length === 0
  ) {
    return { record: null, reason: "import binding identity is incomplete" };
  }
  if (binding.evidenceRefs.length === 0) {
    return { record: null, reason: "import binding has no evidence refs" };
  }
  const importRef = binding.evidenceRefs.find(ref => ref.startsWith("ev:")) ?? null;
  if (importRef === null) {
    return { record: null, reason: "import binding evidence ref is not observed" };
  }
  return {
    record: {
      id: importRef,
      stateRef,
      validity: "valid",
      payload: {
        kind: "import_binding_observation",
        edgeRef: binding.edgeRef,
        edgeKind: binding.edgeKind,
        fromNodeRef: binding.fromNodeRef,
        sourceName: binding.sourceName,
        targetName: binding.targetName,
        sourceModuleRef,
        targetModuleRef,
        moduleSpecifierRaw: binding.moduleSpecifierRaw ?? null,
        evidenceRefs: binding.evidenceRefs,
      },
    },
    reason: null,
  };
}

/**
 * B.6 bounded initial-evidence admission. Reads only the admitted episode
 * data and returns valid `TsJsInitialEvidenceRecord[]` plus explicit reasons
 * for dropped candidates. It never imports a registry, checksum, gold, oracle,
 * or teacher source and never synthesizes an identity.
 */
export function admitInitialEvidence(
  requestId: string,
  episodes: readonly RelationStepEpisode[],
): {
  readonly initialObservation: {
    readonly stateId: string;
    readonly evidence: readonly TsJsInitialEvidenceRecord[];
  } | null;
  readonly invalidReasons: readonly string[];
  readonly initialStateRef: string;
} {
  if (episodes.length === 0) {
    return { initialObservation: null, invalidReasons: ["no admitted episode"], initialStateRef: "" };
  }
  const hasProducerSource = episodes.some(episode =>
    (episode.receipts ?? []).some(receipt => receipt.producerSource !== undefined));
  if (hasProducerSource && episodes.some(episode => episode.requestId !== requestId)) {
    return {
      initialObservation: null,
      invalidReasons: ["producer source episode request mismatch"],
      initialStateRef: "",
    };
  }
  const startEpisode = episodes.find(episode => episode.stepId === multiStepStartStepId(episodes))
    ?? episodes[0]!;
  const stateRef = `ms:${requestId}:${startEpisode.stepId}`;
  const reasons: string[] = [];
  const records = new Map<string, TsJsInitialEvidenceRecord>();
  const duplicateIds = new Set<string>();
  const addRecord = (record: TsJsInitialEvidenceRecord): void => {
    if (records.has(record.id)) {
      reasons.push(`duplicate initial evidence id ${record.id}`);
      duplicateIds.add(record.id);
      return;
    }
    records.set(record.id, record);
  };
  const receipts = startEpisode.receipts ?? [];
  const previous = startEpisode.previousExecution?.state === "known"
    ? startEpisode.previousExecution.value
    : null;
  const previousReceiptRef = nonEmptyString(previous?.receiptRef);
  const expectedPendingRelationRef = nonEmptyString(startEpisode.pendingRelationRef);
  const readReceipt = previousReceiptRef === null
    ? receipts.find(receipt =>
        receipt.action === "read_source"
        && receipt.outcome === "success"
        && receipt.origin === "source_observation"
        && expectedPendingRelationRef !== null
        && receipt.pendingRelationRef === expectedPendingRelationRef)
    : receipts.find(receipt => receipt.receiptId === previousReceiptRef);
  if (readReceipt === undefined) {
    reasons.push("missing source read receipt");
  } else {
    const readAdmission = admittedReadRecords(startEpisode, stateRef, readReceipt, requestId);
    if (readAdmission.records.length === 0) {
      reasons.push(...readAdmission.reasons);
      if (readAdmission.reasons.length === 0) reasons.push("source read receipt not admitted");
    }
    for (const record of readAdmission.records) addRecord(record);
  }
  const lexicalImportEdges = new Set(receipts.flatMap(receipt => {
    const source = receipt.producerSource;
    return source?.kind === "nnanything.tsjs.producer-source.lexical.v1"
      && source.rawObservation.bindingKind === "import"
      ? [`edge:${source.callSiteRef}:import`]
      : [];
  }));
  for (const binding of startEpisode.observedBindings ?? []) {
    if (binding.edgeKind !== "import") continue;
    if (lexicalImportEdges.has(binding.edgeRef)) continue;
    const importAdmission = admittedImportRecord(startEpisode, stateRef, binding);
    if (importAdmission.record === null) {
      reasons.push(
        `import binding ${binding.edgeRef} not admitted: ${importAdmission.reason ?? "unknown"}`,
      );
      continue;
    }
    addRecord(importAdmission.record);
  }
  for (const duplicateId of duplicateIds) {
    records.delete(duplicateId);
  }
  const evidence = [...records.values()];
  if (evidence.length === 0 && reasons.length === 0) {
    reasons.push("no admitted initial evidence");
  }
  return {
    initialObservation: { stateId: stateRef, evidence },
    invalidReasons: uniqueRefs(reasons),
    initialStateRef: stateRef,
  };
}

function rootTerminalPrediction(state: MultiStepState): TsJsPredictedJudgement {
  if (state.terminalKind !== "judge") return null;
  if (state.terminalJudgement === "judge=true") return "true";
  if (state.terminalJudgement === "judge=false") return "false";
  if (state.terminalJudgement === "judge=unknown") return "unknown";
  return null;
}

function enumerationClosed(state: MultiStepState): boolean {
  if (state.context.candidateGroup.enumeration !== "complete") return false;
  if (state.context.localCandidateCursor?.state !== "closed") return false;
  if ((state.context.remainingObligations ?? []).length > 0) return false;
  return !state.context.candidateGroup.candidates.some(candidate =>
    candidate.optionSemantics === "advance" || candidate.optionSemantics === "observe");
}

function executedEpisodesOf(
  state: MultiStepState,
  episodes: readonly RelationStepEpisode[],
): readonly RelationStepEpisode[] {
  const executed = new Set([...state.stepSequence, state.context.stepId]);
  return episodes.filter(episode => executed.has(episode.stepId));
}

function observedLocalFactsOf(
  episode: RelationStepEpisode,
): readonly TsJsObservedLocalFact[] {
  return (episode as AdmittedEpisode).observedLocalFacts ?? [];
}

function observedCompletionGap(
  code: TsJsObservedCompletionGapCode,
  reason: string,
  evidenceRefs: readonly string[] = [],
  item?: { readonly kind: string; readonly subjectRef: string },
): TsJsObservedCompletionGap {
  return {
    code,
    reason,
    evidenceRefs: uniqueRefs(evidenceRefs),
    ...(item === undefined ? {} : { kind: item.kind, subjectRef: item.subjectRef }),
  };
}

export function assessTsJsLexicalCompletion(
  episodes: readonly RelationStepEpisode[],
  state: TsJsObservedCompletionState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): TsJsObservedDynamicCompletionAssessment {
  const executed = executedEpisodesOf(
    state as unknown as MultiStepState,
    episodes,
  );
  const producerEpisodes = executed.filter(episode =>
    (episode.receipts ?? []).some(receipt =>
      receipt.producerSource?.kind === "nnanything.tsjs.producer-source.lexical.v1"));
  if (producerEpisodes.length === 0) {
    return {
      status: "not_applicable",
      producer_backed: false,
      evidenceRefs: [],
      gaps: [],
    };
  }
  if (producerEpisodes.length !== 1) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: [],
      gaps: [observedCompletionGap(
        "producer_branch_ambiguous",
        `lexical branch requires one producer-backed episode, got ${producerEpisodes.length}`,
      )],
    };
  }
  const episode = producerEpisodes[0]!;
  const lexicalReceipts = (episode.receipts ?? []).filter(
    receipt => receipt.producerSource?.kind === "nnanything.tsjs.producer-source.lexical.v1",
  );
  if (lexicalReceipts.length !== 1) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: episode.evidenceRefs,
      gaps: [observedCompletionGap(
        "producer_branch_ambiguous",
        `lexical episode requires one producer receipt, got ${lexicalReceipts.length}`,
      )],
    };
  }
  const receipt = lexicalReceipts[0]!;
  const source = receipt.producerSource;
  if (source?.kind !== "nnanything.tsjs.producer-source.lexical.v1") {
    return {
      status: "not_applicable",
      producer_backed: false,
      evidenceRefs: [],
      gaps: [],
    };
  }
  const raw = source.rawObservation;
  const callerReceipt = raw.callerReadReceipt;
  const sourceReceipt = raw.sourceModuleReadReceipt;
  const gaps: TsJsObservedCompletionGap[] = [];
  const requested = episode.requestedDeclaration ?? null;
  const currentRelation = episode.currentRelation;

  if (
    state.context.stepId !== episode.stepId
    || state.context.requestRef !== episode.requestId
    || state.context.goal.targetRef !== episode.targetRef
    || source.sampleId !== episode.sampleId
    || source.requestRef !== episode.requestId
    || source.stepId !== episode.stepId
    || source.fromStepId !== (receipt.fromStepId ?? null)
    || source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== state.context.currentRelation?.callSiteRef
    || source.callSiteRef !== raw.callSiteRef
    || source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== state.context.currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
    || source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (requested?.moduleRef ?? null)
    || receipt.receiptId !== callerReceipt.receiptId
    || receipt.actionRef !== callerReceipt.actionRef
    || receipt.action !== callerReceipt.action
    || receipt.origin !== callerReceipt.origin
    || receipt.outcome !== callerReceipt.outcome
    || receipt.target !== callerReceipt.targetRef
    || !sameStringArray(
      Array.isArray(receipt.result) ? receipt.result as readonly string[] : [],
      callerReceipt.result,
    )
    || !sameStringArray(receipt.evidenceRefs, callerReceipt.evidenceRefs)
  ) {
    gaps.push(observedCompletionGap(
      "producer_binding_mismatch",
      "lexical producer source does not match the exact request/event/episode tuple",
      [source.callSiteRef, callerReceipt.receiptId],
    ));
  }
  if (raw.bindingKind !== "import" || sourceReceipt === null) {
    gaps.push(observedCompletionGap(
      "source_not_observed",
      `lexical relationship is ${raw.bindingKind}, not one observed import`,
      [raw.observationRef, callerReceipt.receiptId],
    ));
  }
  if (
    currentRelation?.binding.state !== "not_observed"
    || currentRelation.binding.reason !== "not_requested"
    || !sameStringArray(currentRelation.binding.evidenceRefs, raw.evidenceRefs)
  ) {
    gaps.push(observedCompletionGap(
      "selector_scope_invalid",
      "lexical relation state must remain not_observed/not_requested",
      raw.evidenceRefs,
    ));
  }
  if (
    episode.sourceContent?.state !== "observed"
    || !sameStringArray(episode.sourceContent.resultRefs, callerReceipt.result)
    || !episode.sourceContent.evidenceRefs.includes(callerReceipt.receiptId)
    || episode.coverage?.note !== "lexical_call_site_binding_source_observed"
  ) {
    gaps.push(observedCompletionGap(
      "source_not_observed",
      "lexical caller source content is not truthfully observed",
      [callerReceipt.receiptId],
    ));
  }

  const successfulFiles = successfulProducerFiles(source.producerRequest, source.coverage);
  if (
    !successfulFiles.includes(raw.callerFile)
    || source.coverage.truncated
    || source.coverage.scopeFilesFailed.some(entry =>
      entry.file === raw.callerFile || entry.file === raw.sourceModuleFile)
    || source.coverage.skipped.some(entry =>
      entry.file === raw.callerFile || entry.file === raw.sourceModuleFile)
    || source.coverage.parseErrorFiles.some(entry =>
      entry.file === raw.callerFile || entry.file === raw.sourceModuleFile)
  ) {
    gaps.push(observedCompletionGap(
      "source_not_observed",
      "lexical work has a failed, skipped, truncated, or unparsed related source file",
      [callerReceipt.receiptId, sourceReceipt?.receiptId ?? ""],
    ));
  }

  const readRecordFor = (
    read: NonNullable<TsJsLexicalProducerSourceBinding["rawObservation"]["sourceModuleReadReceipt"]>
      | TsJsLexicalProducerSourceBinding["rawObservation"]["callerReadReceipt"],
  ): TsJsInitialEvidenceRecord | null => {
    const matches = initialEvidence.filter(record =>
      record.validity === "valid"
      && record.payload.kind === "source_read_receipt"
      && record.id === read.receiptId);
    if (matches.length !== 1) return null;
    const record = matches[0]!;
    if (
      record.payload.kind !== "source_read_receipt"
      || record.payload.receiptId !== read.receiptId
      || record.payload.actionRef !== read.actionRef
      || record.payload.origin !== read.origin
      || record.payload.outcome !== read.outcome
      || record.payload.targetRef !== read.targetRef
      || record.payload.requestRef !== source.requestRef
      || record.payload.stepId !== source.stepId
      || record.payload.callSiteRef !== source.callSiteRef
      || record.payload.requestedDeclarationRef !== source.requestedDeclarationRef
      || record.payload.requestedModuleRef !== source.requestedModuleRef
      || record.payload.pendingRelationRef !== source.pendingRelationRef
      || !sameStringArray(record.payload.resultRefs, read.result)
      || !sameStringArray(
        (record.payload.modules ?? []).map(module => module.file),
        read.modules.map(module => module.file),
      )
    ) return null;
    return record;
  };
  const callerRead = readRecordFor(callerReceipt);
  const sourceRead = sourceReceipt === null ? null : readRecordFor(sourceReceipt);
  if (callerRead === null) {
    gaps.push(observedCompletionGap(
      "read_record_missing",
      `lexical caller read requires one admitted record for ${callerReceipt.receiptId}`,
      [callerReceipt.receiptId],
    ));
  }
  if (sourceReceipt !== null && sourceRead === null) {
    gaps.push(observedCompletionGap(
      "read_record_missing",
      `lexical source read requires one admitted record for ${sourceReceipt.receiptId}`,
      [sourceReceipt.receiptId],
    ));
  }

  if (
    raw.sourceName === null
    || raw.targetName === null
    || raw.moduleSpecifierRaw === null
    || raw.sourceModuleFile === null
    || raw.sourceModuleRef === null
    || raw.targetModuleRef === null
    || raw.importDeclarationRef === null
    || sourceReceipt === null
  ) {
    gaps.push(observedCompletionGap(
      "callable_identity_invalid",
      "lexical import identity is incomplete",
      [raw.observationRef],
    ));
  }

  const edge = (episode.observedBindings ?? []).length === 1
    ? episode.observedBindings![0]!
    : null;
  if (
    edge === null
    || edge.edgeRef !== `edge:${raw.callSiteRef}:import`
    || edge.callSiteRef !== raw.callSiteRef
    || edge.fromNodeRef !== raw.callerModuleRef
    || edge.edgeKind !== "import"
    || edge.sourceName !== raw.sourceName
    || edge.targetName !== raw.targetName
    || edge.sourceModule.state !== "known"
    || edge.sourceModule.value !== raw.sourceModuleRef
    || edge.targetModule.state !== "known"
    || edge.targetModule.value !== raw.targetModuleRef
    || edge.moduleSpecifierRaw !== raw.moduleSpecifierRaw
    || edge.sourceContent.state !== "observed"
    || sourceReceipt === null
    || raw.importDeclarationRef === null
    || !sameStringArray(edge.sourceContent.resultRefs, [sourceReceipt.receiptId])
    || !sameStringArray(
      edge.sourceContent.evidenceRefs,
      sourceReceipt.evidenceRefs,
    )
    || !sameStringArray(edge.evidenceRefs, raw.evidenceRefs)
    || !edge.evidenceRefs.includes(raw.importDeclarationRef)
  ) {
    gaps.push(observedCompletionGap(
      "callable_identity_invalid",
      "lexical import edge does not retain the exact call and source read",
      [raw.callSiteRef, ...(sourceReceipt?.evidenceRefs ?? [])],
    ));
  }

  const importRecords = raw.importDeclarationRef === null
    ? []
    : initialEvidence.filter(record =>
        record.validity === "valid"
        && record.payload.kind === "import_binding_observation"
        && record.id === raw.importDeclarationRef);
  if (
    importRecords.length !== 1
    || importRecords[0]?.payload.kind !== "import_binding_observation"
    || edge === null
    || importRecords[0].payload.edgeRef !== edge.edgeRef
    || importRecords[0].payload.fromNodeRef !== edge.fromNodeRef
    || importRecords[0].payload.sourceName !== edge.sourceName
    || importRecords[0].payload.targetName !== edge.targetName
    || importRecords[0].payload.sourceModuleRef !== edge.sourceModule.value
    || importRecords[0].payload.targetModuleRef !== edge.targetModule.value
    || importRecords[0].payload.moduleSpecifierRaw !== edge.moduleSpecifierRaw
    || !sameStringArray(importRecords[0].payload.evidenceRefs, raw.evidenceRefs)
  ) {
    gaps.push(observedCompletionGap(
      "read_record_mismatch",
      "lexical import binding record does not retain the admitted edge",
      [raw.importDeclarationRef ?? ""],
    ));
  }

  let actualDeclarationRef: string | null = null;
  if (
    source.sourceSymbols.length !== 1
    || new Set(source.sourceSymbols.map(symbol => symbol.symbolId)).size
      !== source.sourceSymbols.length
  ) {
    gaps.push(observedCompletionGap(
      "callable_identity_invalid",
      "lexical completion requires one unique observed source symbol",
      [raw.observationRef],
    ));
  } else {
    const symbol = source.sourceSymbols[0]!;
    const topLevel = symbol.kind === "function"
      && symbol.declaredIn === "file"
      && symbol.lexicalScope.length === 0
      && symbol.ownerType === null
      && symbol.ownerKind === null;
    if (
      !topLevel
      || symbol.file !== raw.sourceModuleFile
      || symbol.name !== raw.sourceName
    ) {
      gaps.push(observedCompletionGap(
        "callable_identity_invalid",
        "lexical completion requires one top-level function declaration",
        [symbol.symbolId],
      ));
    } else {
      actualDeclarationRef = `decl:${symbol.file}#top:${symbol.name}`;
      const declarations = (episode.observedDeclarations ?? []).filter(declaration =>
        declaration.declarationRef === actualDeclarationRef);
      const declaration = declarations.length === 1 ? declarations[0]! : null;
      if (
        declaration === null
        || declaration.moduleRef !== raw.sourceModuleRef
        || declaration.name !== symbol.name
        || declaration.role !== "import"
        || declaration.kind !== symbol.kind
        || !declaration.evidenceRefs.includes(symbol.symbolId)
      ) {
        gaps.push(observedCompletionGap(
          "callable_identity_invalid",
          "lexical declaration does not reconstruct from the observed symbol",
          [symbol.symbolId, actualDeclarationRef],
        ));
      }
    }
  }

  if (
    requested === null
    || requested.name !== raw.sourceName
    || requested.kind !== "function"
    || requested.declarationRef.length === 0
  ) {
    gaps.push(observedCompletionGap(
      "requested_target_mapping_invalid",
      "lexical request does not identify one same-name function declaration",
      [raw.observationRef, source.requestedDeclarationRef],
    ));
  }
  if (
    episode.remainingObligations === undefined
    || episode.remainingObligations.length !== 0
    || episode.localCandidateCursor === undefined
    || episode.localCandidateCursor.state !== "closed"
    || episode.localCandidateCursor.pendingRelationRef !== source.pendingRelationRef
    || !enumerationClosed(state as unknown as MultiStepState)
  ) {
    gaps.push(observedCompletionGap(
      "work_state_open",
      "lexical completion requires closed cursor and empty pending work",
      [
        callerReceipt.receiptId,
        ...(episode.localCandidateCursor?.evidenceRefs ?? []),
      ],
    ));
  }

  const uniqueGaps = gaps.filter((gap, index) =>
    gaps.findIndex(candidate =>
      candidate.code === gap.code
      && candidate.reason === gap.reason
      && sameStringArray(candidate.evidenceRefs, gap.evidenceRefs)) === index);
  const relationMatchesRequested = actualDeclarationRef !== null
    && requested !== null
    && requested.declarationRef === actualDeclarationRef
    && canonicalRepoFileFromModuleRef(requested.moduleRef)
      === canonicalRepoFileFromModuleRef(raw.sourceModuleRef)
    && requested.name === raw.sourceName
    && requested.kind === "function";
  if (uniqueGaps.length > 0) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: uniqueRefs([
        callerReceipt.receiptId,
        ...uniqueGaps.flatMap(gap => gap.evidenceRefs),
      ]),
      gaps: uniqueGaps,
      actualDeclarationRef,
      relationMatchesRequested,
    };
  }
  return {
    status: "supported",
    producer_backed: true,
    evidenceRefs: uniqueRefs([
      callerReceipt.receiptId,
      ...(sourceReceipt === null ? [] : [sourceReceipt.receiptId]),
      ...(raw.importDeclarationRef === null ? [] : [raw.importDeclarationRef]),
      ...source.sourceSymbols.map(symbol => symbol.symbolId),
    ]),
    gaps: [],
    actualDeclarationRef,
    relationMatchesRequested,
  };
}

/**
 * Deterministic source-local completion assessment. It validates already
 * admitted observation evidence and never loads a model or produces a
 * judgement. The root controller remains the only owner of terminal mapping.
 */
export function assessTsJsObservedDynamicCompletion(
  episodes: readonly RelationStepEpisode[],
  state: TsJsObservedCompletionState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): TsJsObservedDynamicCompletionAssessment {
  const executed = executedEpisodesOf(
    state as unknown as MultiStepState,
    episodes,
  );
  const producerEpisodes = executed.filter(episode =>
    (episode.receipts ?? []).some(receipt =>
      receipt.producerSource?.kind === "nnanything.tsjs.producer-source.v1"));
  if (producerEpisodes.length === 0) {
    return {
      status: "not_applicable",
      producer_backed: false,
      evidenceRefs: [],
      gaps: [],
    };
  }

  const gaps: TsJsObservedCompletionGap[] = [];
  if (producerEpisodes.length !== 1) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: [],
      gaps: [observedCompletionGap(
        "producer_branch_ambiguous",
        `observed-source branch requires one producer-backed episode, got ${producerEpisodes.length}`,
      )],
    };
  }

  const episode = producerEpisodes[0]!;
  const producerReceipts = (episode.receipts ?? []).filter(
    receipt => receipt.producerSource?.kind === "nnanything.tsjs.producer-source.v1",
  );
  if (producerReceipts.length !== 1) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: episode.evidenceRefs,
      gaps: [observedCompletionGap(
        "producer_branch_ambiguous",
        `observed-source episode requires one producer source receipt, got ${producerReceipts.length}`,
      )],
    };
  }

  const receipt = producerReceipts[0]!;
  const source = receipt.producerSource;
  if (source?.kind !== "nnanything.tsjs.producer-source.v1") {
    return {
      status: "not_applicable",
      producer_backed: false,
      evidenceRefs: [],
      gaps: [],
    };
  }
  const raw = source.rawObservation;
  const rawReceipt = raw.sourceReadReceipt;
  const sourceReadRef = raw.sourceReadRef;
  const successfulReadFiles = new Set(
    successfulProducerFiles(source.producerRequest, source.coverage),
  );
  const primaryReadFiles = new Set(rawReceipt.modules.map(module => module.file));
  const currentRelation = episode.currentRelation;
  const currentBinding = currentRelation?.binding.state === "known"
    ? currentRelation.binding.value
    : null;
  const contextRelation = state.context.currentRelation?.binding.state === "known"
    ? state.context.currentRelation.binding.value
    : null;
  const requestedDeclaration = episode.requestedDeclaration ?? null;

  if (
    episode.receipts === undefined
    || state.context.stepId !== episode.stepId
    || state.context.requestRef !== episode.requestId
    || state.context.goal.targetRef !== episode.targetRef
    || source.sampleId !== episode.sampleId
    || source.requestRef !== episode.requestId
    || source.stepId !== episode.stepId
    || source.fromStepId !== (receipt.fromStepId ?? null)
    || source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== contextRelation?.callSiteRef
    || source.callSiteRef !== raw.callSiteRef
    || raw.binding.callSiteRef !== source.callSiteRef
    || source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== state.context.currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
    || source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (requestedDeclaration?.moduleRef ?? null)
    || rawReceipt.receiptId !== receipt.receiptId
    || rawReceipt.actionRef !== receipt.actionRef
    || rawReceipt.action !== receipt.action
    || rawReceipt.origin !== receipt.origin
    || rawReceipt.outcome !== receipt.outcome
    || rawReceipt.targetRef !== receipt.target
  ) {
    gaps.push(observedCompletionGap(
      "producer_binding_mismatch",
      "producer source does not match the exact request/event/episode tuple",
      [sourceReadRef, episode.callSiteRef ?? ""],
    ));
  }

  if (
    episode.sourceContent?.state !== "observed"
    || !episode.sourceContent.evidenceRefs.includes(sourceReadRef)
    || episode.coverage?.targetModuleReached !== true
    || episode.coverage.note !== "runtime_selector_source_observed"
    || !sameStringArray(
      episode.sourceContent.resultRefs as readonly string[],
      rawReceipt.result,
    )
  ) {
    gaps.push(observedCompletionGap(
      "source_not_observed",
      "source content or target-module coverage is not truthfully observed",
      [sourceReadRef],
    ));
  }

  const readRecords = initialEvidence.filter(record =>
    record.validity === "valid"
    && record.payload.kind === "source_read_receipt"
    && record.id === sourceReadRef);
  if (readRecords.length !== 1) {
    gaps.push(observedCompletionGap(
      "read_record_missing",
      `observed-source completion requires one admitted read record for ${sourceReadRef}`,
      [sourceReadRef],
    ));
  } else {
    const record = readRecords[0]!;
    if (
      record.payload.kind !== "source_read_receipt"
      || record.payload.callSiteRef !== source.callSiteRef
      || record.payload.requestRef !== source.requestRef
      || record.payload.stepId !== source.stepId
      || record.payload.requestedDeclarationRef !== source.requestedDeclarationRef
      || record.payload.requestedModuleRef !== source.requestedModuleRef
      || record.payload.pendingRelationRef !== source.pendingRelationRef
      || !sameStringArray(record.payload.resultRefs, rawReceipt.result)
      || !sameStringArray(
        (record.payload.modules ?? []).map(module => module.file),
        rawReceipt.modules.map(module => module.file),
      )
    ) {
      gaps.push(observedCompletionGap(
        "read_record_mismatch",
        "admitted read record does not retain the producer source/event tuple",
        [sourceReadRef],
      ));
    }
  }

  if (
    !raw.binding.evidenceRefs.includes(sourceReadRef)
    || !raw.binding.resolution.evidenceRefs.includes(sourceReadRef)
    || raw.binding.bindingMode !== "dynamic"
    || raw.binding.resolution.status !== "dynamic"
    || raw.binding.resolution.reason !== "dynamic_undecidable"
    || raw.binding.declarationRefs.length !== 0
    || raw.binding.scopeRef !== null
    || currentBinding === null
    || currentBinding === undefined
    || contextRelation === null
    || contextRelation === undefined
    || currentBinding.symbolRef !== raw.binding.symbolRef
    || contextRelation.symbolRef !== raw.binding.symbolRef
    || currentBinding.role !== raw.binding.role
    || contextRelation.role !== raw.binding.role
    || currentBinding.bindingMode !== "dynamic"
    || contextRelation.bindingMode !== "dynamic"
  ) {
    gaps.push(observedCompletionGap(
      "selector_scope_invalid",
      "dynamic selector binding is not preserved across observation, episode, and state",
      [sourceReadRef, raw.observationRef],
    ));
  }

  const tableFactMatches = raw.facts.filter(fact => fact.role === "selector_candidate_table");
  const runtimeFactMatches = raw.facts.filter(fact => fact.role === "runtime_selector_dependency");
  const tableFact = tableFactMatches.length === 1 ? tableFactMatches[0]! : null;
  const runtimeFact = runtimeFactMatches.length === 1 ? runtimeFactMatches[0]! : null;
  const projectedFacts = observedLocalFactsOf(episode);
  if (
    raw.facts.length !== 2
    || tableFact === null
    || runtimeFact === null
    || tableFact.state !== "known"
    || runtimeFact.state !== "known"
    || !tableFact.evidenceRefs.includes(sourceReadRef)
    || !runtimeFact.evidenceRefs.includes(sourceReadRef)
    || projectedFacts.length !== 2
    || projectedFacts.some((fact, index) =>
      fact.factRef !== raw.facts[index]?.factRef
      || fact.role !== raw.facts[index]?.role
      || fact.state !== raw.facts[index]?.state
      || fact.value !== raw.facts[index]?.value
      || !sameStringArray(fact.evidenceRefs, raw.facts[index]?.evidenceRefs ?? []))
  ) {
    gaps.push(observedCompletionGap(
      "selector_structure_invalid",
      "source-backed selector role facts are incomplete or substituted",
      [sourceReadRef, raw.observationRef],
    ));
  }

  const table = raw.callableTable;
  const memberInitializers = new Set<string>();
  const identityDeclarations = new Set<string>();
  if (table === undefined || table.members.length < 2) {
    gaps.push(observedCompletionGap(
      "selector_structure_invalid",
      "typed callable table is missing or has no distinct alternative",
      [sourceReadRef, raw.observationRef],
    ));
  } else {
    for (const member of table.members) {
      if (
        memberInitializers.has(member.initializerRef)
        || member.initializerRef.length === 0
      ) {
        gaps.push(observedCompletionGap(
          "callable_identity_invalid",
          "callable table repeats or omits an initializer identity",
          [table.tableRef, member.initializerRef],
        ));
        continue;
      }
      memberInitializers.add(member.initializerRef);
      const identity = member.callableIdentity;
      if (
        identity === null
        || !isTsJsCallableIdentityExact(identity, member.initializerRef)
        || identityDeclarations.has(identity.declarationRef)
      ) {
        gaps.push(observedCompletionGap(
          "callable_identity_invalid",
          `callable identity ${member.name} is absent, substituted, or duplicated`,
          [table.tableRef, member.initializerRef],
        ));
      } else {
        identityDeclarations.add(identity.declarationRef);
      }
    }
  }

  const requestedFile = requestedDeclaration === null
    ? null
    : moduleFileFromRef(requestedDeclaration.moduleRef ?? null);
  const matchedMembers = requestedDeclaration === null || table === undefined
    ? []
    : table.members.filter(member => {
        const identity = member.callableIdentity;
        return requestedFile !== null
          && requestedDeclaration.kind === "function"
          && (requestedDeclaration.role === undefined
            || requestedDeclaration.role === "member"
            || requestedDeclaration.role === "unspecified")
          && identity !== null
          && isTsJsCallableIdentityExact(identity, member.initializerRef)
          && identity.moduleRef === requestedFile
          && identity.declarationRef === requestedDeclaration.declarationRef;
      });
  const distinctAlternatives = matchedMembers.length === 1 && table !== undefined
    ? table.members.filter(member =>
        member.initializerRef !== matchedMembers[0]!.initializerRef
        && member.callableIdentity !== null
        && isTsJsCallableIdentityExact(member.callableIdentity, member.initializerRef))
    : [];
  if (matchedMembers.length !== 1 || distinctAlternatives.length === 0) {
    gaps.push(observedCompletionGap(
      "requested_target_mapping_invalid",
      matchedMembers.length === 1
        ? "typed callable table has no distinct source-local alternative"
        : "requested declaration does not identify exactly one typed callable",
      [raw.observationRef, sourceReadRef, table?.tableRef ?? ""],
    ));
  }

  const derivation = deriveTsJsObservedCompletionRequirements({
    requestRef: source.requestRef,
    pendingRelationRef: source.pendingRelationRef,
    callSiteRef: source.callSiteRef,
    requestedDeclarationRef: source.requestedDeclarationRef,
    requestedModuleRef: source.requestedModuleRef,
    producerRequest: source.producerRequest,
    observation: raw,
  });
  for (const gap of derivation.gaps) {
    gaps.push(observedCompletionGap(
      "completion_requirements_invalid",
      gap.reason,
      gap.subjectRef === null ? [] : [gap.subjectRef],
    ));
  }
  const completionWork = source.completionWork;
  if (completionWork === undefined) {
    gaps.push(observedCompletionGap(
      "completion_work_missing",
      "producer-backed observed-source episode has no completionWork",
      [sourceReadRef],
    ));
  } else if (derivation.gaps.length === 0) {
    const expected = new Map(
      derivation.requirements.map(requirement => [
        `${requirement.kind}\u0000${requirement.subjectRef}`,
        requirement,
      ]),
    );
    const actual = new Map<string, typeof completionWork.items[number]>();
    for (const item of completionWork.items) {
      const key = `${item.kind}\u0000${item.subjectRef}`;
      if (actual.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_duplicate_item",
          `completionWork repeats ${item.kind}:${item.subjectRef}`,
          item.disposition.evidenceRefs,
          item,
        ));
        continue;
      }
      actual.set(key, item);
    }
    for (const [key, requirement] of expected) {
      if (!actual.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_omits_required_item",
          `completionWork omits ${requirement.kind}:${requirement.subjectRef}`,
          [sourceReadRef],
          requirement,
        ));
      }
    }
    for (const [key, item] of actual) {
      if (!expected.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_unexpected_item",
          `completionWork contains unexpected ${item.kind}:${item.subjectRef}`,
          item.disposition.evidenceRefs,
          item,
        ));
      }
    }
  }

  const knownRefs = new Set<string>([
    raw.observationRef,
    raw.callSiteRef,
    sourceReadRef,
    raw.binding.symbolRef,
    ...raw.binding.evidenceRefs,
    ...raw.binding.resolution.evidenceRefs,
    ...raw.facts.flatMap(fact => [fact.factRef, ...fact.evidenceRefs]),
    ...rawReceipt.result,
    ...rawReceipt.evidenceRefs,
    ...(table === undefined
      ? []
      : [
          table.tableRef,
          ...table.members.flatMap(member => [
            member.initializerRef,
            ...(member.callableIdentity === null ? [] : [member.callableIdentity.declarationRef]),
          ]),
        ]),
    source.requestedDeclarationRef,
  ]);
  for (const item of completionWork?.items ?? []) {
    if (item.disposition.state !== "satisfied") {
      gaps.push(observedCompletionGap(
        "completion_work_unsatisfied",
        `${item.kind}:${item.subjectRef} is ${item.disposition.state}: ${item.disposition.reason}`,
        item.disposition.evidenceRefs,
        item,
      ));
      continue;
    }
    const evidenceRefs = item.disposition.evidenceRefs;
    if (
      evidenceRefs.length === 0
      || evidenceRefs.some(ref => ref.length === 0 || !knownRefs.has(ref))
    ) {
      gaps.push(observedCompletionGap(
        "completion_evidence_invalid",
        `${item.kind}:${item.subjectRef} cites evidence outside retained producer output`,
        evidenceRefs,
        item,
      ));
      continue;
    }
    const requires = (ref: string): boolean => evidenceRefs.includes(ref);
    if (item.kind === "source_read") {
      const moduleResultRef = `${sourceReadRef}:module:${item.subjectRef}`;
      const requiresSharedModuleResult = primaryReadFiles.has(item.subjectRef);
      if (
        source.coverage.truncated
        || !successfulReadFiles.has(item.subjectRef)
        || !requires(sourceReadRef)
        || (requiresSharedModuleResult && !requires(moduleResultRef))
        || readRecords.length !== 1
      ) {
        gaps.push(observedCompletionGap(
          "completion_evidence_invalid",
          `source_read:${item.subjectRef} lacks the shared admitted read and module result`,
          [sourceReadRef, moduleResultRef],
          item,
        ));
      }
    } else if (item.kind === "selector_structure") {
      if (
        table === undefined
        || tableFact === null
        || runtimeFact === null
        || !requires(raw.observationRef)
        || !requires(sourceReadRef)
        || !requires(tableFact.factRef)
        || !requires(runtimeFact.factRef)
        || !requires(table.tableRef)
      ) {
        gaps.push(observedCompletionGap(
          "selector_structure_invalid",
          "selector_structure lacks its observation, read, role facts, or typed table",
          evidenceRefs,
          item,
        ));
      }
    } else if (item.kind === "callable_identity") {
      const member = table?.members.find(entry => entry.initializerRef === item.subjectRef);
      if (
        member === undefined
        || member.callableIdentity === null
        || !requires(member.initializerRef)
        || !requires(member.callableIdentity.declarationRef)
        || !requires(sourceReadRef)
      ) {
        gaps.push(observedCompletionGap(
          "callable_identity_invalid",
          "callable_identity lacks its exact member, declaration, or shared read",
          evidenceRefs,
          item,
        ));
      }
    } else if (item.kind === "requested_target_mapping") {
      if (
        matchedMembers.length !== 1
        || table === undefined
        || !requires(source.requestedDeclarationRef)
        || !requires(matchedMembers[0]!.initializerRef)
        || !requires(sourceReadRef)
        || !requires(table.tableRef)
      ) {
        gaps.push(observedCompletionGap(
          "requested_target_mapping_invalid",
          "requested_target_mapping lacks one exact typed member and its shared evidence",
          evidenceRefs,
          item,
        ));
      }
    } else if (item.kind === "selector_scope") {
      if (
        runtimeFact === null
        || !requires(raw.observationRef)
        || !requires(sourceReadRef)
        || !requires(runtimeFact.factRef)
        || !requires(raw.callSiteRef)
      ) {
        gaps.push(observedCompletionGap(
          "selector_scope_invalid",
          "selector_scope lacks the accepted dynamic runtime-selector evidence",
          evidenceRefs,
          item,
        ));
      }
    }
  }

  if (
    episode.remainingObligations === undefined
    || episode.remainingObligations.length !== 0
    || episode.localCandidateCursor === undefined
    || episode.localCandidateCursor.state !== "closed"
    || episode.localCandidateCursor.pendingRelationRef !== source.pendingRelationRef
    || !enumerationClosed(state as unknown as MultiStepState)
  ) {
    gaps.push(observedCompletionGap(
      "work_state_open",
      "observed-source completion requires explicit closed cursor and empty pending work",
      [
        sourceReadRef,
        ...(episode.localCandidateCursor?.evidenceRefs ?? []),
      ],
    ));
  }

  const uniqueGaps = gaps.filter((gap, index) =>
    gaps.findIndex(candidate =>
      candidate.code === gap.code
      && candidate.reason === gap.reason
      && candidate.kind === gap.kind
      && candidate.subjectRef === gap.subjectRef
      && sameStringArray(candidate.evidenceRefs, gap.evidenceRefs)) === index);
  if (uniqueGaps.length > 0) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: uniqueRefs([
        sourceReadRef,
        ...uniqueGaps.flatMap(gap => gap.evidenceRefs),
      ]),
      gaps: uniqueGaps,
    };
  }

  return {
    status: "supported",
    producer_backed: true,
    evidenceRefs: uniqueRefs([
      sourceReadRef,
      raw.observationRef,
      ...readRecords.map(record => record.id),
      ...(table === undefined ? [] : [table.tableRef]),
    ]),
    gaps: [],
  };
}

export function assessTsJsObservedStaticSelectedRead(
  episodes: readonly RelationStepEpisode[],
  state: TsJsObservedCompletionState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): TsJsObservedDynamicCompletionAssessment {
  const executed = executedEpisodesOf(
    state as unknown as MultiStepState,
    episodes,
  );
  const producerEpisodes = executed.filter(episode =>
    (episode.receipts ?? []).some(receipt =>
      receipt.producerSource?.kind
        === "nnanything.tsjs.producer-source.static-selected.v1"));
  if (producerEpisodes.length === 0) {
    return {
      status: "not_applicable",
      producer_backed: false,
      evidenceRefs: [],
      gaps: [],
    };
  }
  if (producerEpisodes.length !== 1) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: [],
      gaps: [observedCompletionGap(
        "producer_branch_ambiguous",
        `static-selected read requires one producer-backed episode, got ${producerEpisodes.length}`,
      )],
    };
  }

  const episode = producerEpisodes[0]!;
  const staticReceipts = (episode.receipts ?? []).filter(
    receipt =>
      receipt.producerSource?.kind
        === "nnanything.tsjs.producer-source.static-selected.v1",
  );
  if (staticReceipts.length !== 1) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: episode.evidenceRefs,
      gaps: [observedCompletionGap(
        "producer_branch_ambiguous",
        `static-selected episode requires one static producer receipt, got ${staticReceipts.length}`,
      )],
    };
  }

  const receipt = staticReceipts[0]!;
  const source = receipt.producerSource as TsJsStaticProducerSourceBinding;
  const raw = source.rawObservation;
  const rawReceipt = raw.sourceReadReceipt;
  const sourceReadRef = raw.sourceReadRef;
  const gaps: TsJsObservedCompletionGap[] = [];
  const currentRelation = episode.currentRelation;
  const currentBinding = currentRelation?.binding.state === "known"
    ? currentRelation.binding.value
    : null;
  const contextRelation = state.context.currentRelation?.binding.state === "known"
    ? state.context.currentRelation.binding.value
    : null;
  const requestedDeclaration = episode.requestedDeclaration ?? null;

  if (
    state.context.stepId !== episode.stepId
    || state.context.requestRef !== episode.requestId
    || state.context.goal.targetRef !== episode.targetRef
    || source.sampleId !== episode.sampleId
    || source.requestRef !== episode.requestId
    || source.stepId !== episode.stepId
    || source.fromStepId !== (receipt.fromStepId ?? null)
    || source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== contextRelation?.callSiteRef
    || source.callSiteRef !== raw.callSiteRef
    || raw.binding.callSiteRef !== source.callSiteRef
    || source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== state.context.currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
    || source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (requestedDeclaration?.moduleRef ?? null)
    || rawReceipt.receiptId !== receipt.receiptId
    || rawReceipt.actionRef !== receipt.actionRef
    || rawReceipt.action !== receipt.action
    || rawReceipt.origin !== receipt.origin
    || rawReceipt.outcome !== receipt.outcome
    || rawReceipt.targetRef !== receipt.target
  ) {
    gaps.push(observedCompletionGap(
      "producer_binding_mismatch",
      "static producer source does not match the exact request/event/episode tuple",
      [sourceReadRef, episode.callSiteRef ?? ""],
    ));
  }

  if (
    episode.sourceContent?.state !== "observed"
    || !episode.sourceContent.evidenceRefs.includes(sourceReadRef)
    || !sameStringArray(
      episode.sourceContent.resultRefs as readonly string[],
      rawReceipt.result,
    )
  ) {
    gaps.push(observedCompletionGap(
      "source_not_observed",
      "static-selected source content is not truthfully observed",
      [sourceReadRef],
    ));
  }

  const readRecords = initialEvidence.filter(record =>
    record.validity === "valid"
    && record.payload.kind === "source_read_receipt"
    && record.id === sourceReadRef);
  if (readRecords.length !== 1) {
    gaps.push(observedCompletionGap(
      "read_record_missing",
      `static-selected read requires one admitted read record for ${sourceReadRef}`,
      [sourceReadRef],
    ));
  } else {
    const record = readRecords[0]!;
    if (
      record.payload.kind !== "source_read_receipt"
      || record.payload.callSiteRef !== source.callSiteRef
      || record.payload.requestRef !== source.requestRef
      || record.payload.stepId !== source.stepId
      || record.payload.requestedDeclarationRef !== source.requestedDeclarationRef
      || record.payload.requestedModuleRef !== source.requestedModuleRef
      || record.payload.pendingRelationRef !== source.pendingRelationRef
      || !sameStringArray(record.payload.resultRefs, rawReceipt.result)
      || !sameStringArray(
        (record.payload.modules ?? []).map(module => module.file),
        rawReceipt.modules.map(module => module.file),
      )
    ) {
      gaps.push(observedCompletionGap(
        "read_record_mismatch",
        "admitted static read record does not retain the producer source/event tuple",
        [sourceReadRef],
      ));
    }
  }

  const selectedMember = raw.callableTable.members.find(
    member => member.initializerRef === raw.selection.selectedMemberRef,
  );
  const selectedIdentity = selectedMember?.callableIdentity ?? null;
  const requestedMembers = requestedDeclaration === null
    ? []
    : matchingTsJsStaticCallableMembers(raw, requestedDeclaration);
  const requestedMember = requestedMembers.length === 1 ? requestedMembers[0]! : null;
  const requestedIdentity = requestedMember?.callableIdentity ?? null;
  if (
    selectedMember === undefined
    || selectedMember.name !== raw.selection.selectedMemberName
    || selectedIdentity === null
    || !isTsJsCallableIdentityExact(selectedIdentity, selectedMember.initializerRef)
    || selectedIdentity.declarationRef !== raw.selection.selectedDeclarationRef
    || selectedIdentity.moduleRef !== raw.selection.selectedModuleRef
  ) {
    gaps.push(observedCompletionGap(
      "callable_identity_invalid",
      "static-selected member identity does not reconstruct from the typed table",
      [sourceReadRef, raw.observationRef],
    ));
  }

  const observedDeclarations = episode.observedDeclarations ?? [];
  const resolvedDeclarations = observedDeclarations.filter(
    declaration =>
      declaration.declarationRef === raw.selection.selectedDeclarationRef
      && declaration.moduleRef === `module:${raw.selection.selectedModuleRef}`,
  );
  if (
    currentBinding === null
    || currentBinding === undefined
    || contextRelation === null
    || contextRelation === undefined
    || currentBinding.bindingMode !== "bound"
    || contextRelation.bindingMode !== "bound"
    || currentBinding.resolution.status !== "resolved"
    || contextRelation.resolution.status !== "resolved"
    || currentBinding.resolution.declarationRef !== raw.selection.selectedDeclarationRef
    || contextRelation.resolution.declarationRef !== raw.selection.selectedDeclarationRef
    || currentBinding.resolution.moduleRef !== `module:${raw.selection.selectedModuleRef}`
    || contextRelation.resolution.moduleRef !== `module:${raw.selection.selectedModuleRef}`
    || currentBinding.declarationRefs.length !== 1
    || resolvedDeclarations.length !== 1
  ) {
    gaps.push(observedCompletionGap(
      "selector_scope_invalid",
      "static-selected binding is not preserved across observation, episode, and state",
      [sourceReadRef, raw.observationRef],
    ));
  }

  const tableFactMatches = raw.facts.filter(fact => fact.role === "selector_candidate_table");
  const selectedFactMatches = raw.facts.filter(fact => fact.role === "static_selected_member");
  const tableFact = tableFactMatches.length === 1 ? tableFactMatches[0]! : null;
  const selectedFact = selectedFactMatches.length === 1 ? selectedFactMatches[0]! : null;
  const projectedFacts = observedLocalFactsOf(episode);
  if (
    raw.facts.length !== 2
    || tableFact === null
    || selectedFact === null
    || tableFact.state !== "known"
    || selectedFact.state !== "known"
    || !tableFact.evidenceRefs.includes(sourceReadRef)
    || !selectedFact.evidenceRefs.includes(sourceReadRef)
    || projectedFacts.length !== 2
    || projectedFacts.some((fact, index) =>
      fact.factRef !== raw.facts[index]?.factRef
      || fact.role !== raw.facts[index]?.role
      || fact.state !== raw.facts[index]?.state
      || fact.value !== raw.facts[index]?.value
      || !sameStringArray(fact.evidenceRefs, raw.facts[index]?.evidenceRefs ?? []))
  ) {
    gaps.push(observedCompletionGap(
      "selector_structure_invalid",
      "static-selected source-backed role facts are incomplete or substituted",
      [sourceReadRef, raw.observationRef],
    ));
  }

  const completionWork = source.completionWork;
  const sharedReadAdmitted = readRecords.length === 1
    && !gaps.some(gap => gap.code === "read_record_mismatch");
  if (completionWork === undefined) {
    gaps.push(observedCompletionGap(
      "completion_work_missing",
      "static-selected episode has no completionWork",
      [sourceReadRef],
    ));
  } else {
    const derivation = deriveTsJsStaticSelectedCompletionRequirements({
      requestRef: source.requestRef,
      pendingRelationRef: source.pendingRelationRef,
      callSiteRef: source.callSiteRef,
      requestedDeclarationRef: source.requestedDeclarationRef,
      requestedModuleRef: source.requestedModuleRef,
      producerRequest: source.producerRequest,
      observation: raw,
    });
    for (const gap of derivation.gaps) {
      gaps.push(observedCompletionGap(
        "completion_requirements_invalid",
        gap.reason,
        gap.subjectRef === null ? [] : [gap.subjectRef],
      ));
    }
    const expected = new Map(
      derivation.requirements.map(requirement => [
        `${requirement.kind}\u0000${requirement.subjectRef}`,
        requirement,
      ]),
    );
    const actual = new Map<string, typeof completionWork.items[number]>();
    for (const item of completionWork.items) {
      const key = `${item.kind}\u0000${item.subjectRef}`;
      if (actual.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_duplicate_item",
          `static completionWork repeats ${item.kind}:${item.subjectRef}`,
          item.disposition.evidenceRefs,
          item,
        ));
        continue;
      }
      actual.set(key, item);
    }
    for (const [key, requirement] of expected) {
      if (!actual.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_omits_required_item",
          `static completionWork omits ${requirement.kind}:${requirement.subjectRef}`,
          [sourceReadRef],
          requirement,
        ));
      }
    }
    for (const [key, item] of actual) {
      if (!expected.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_unexpected_item",
          `static completionWork contains unexpected ${item.kind}:${item.subjectRef}`,
          item.disposition.evidenceRefs,
          item,
        ));
      }
    }
    const relationCompletion = actual.get(
      `relation_completion\u0000${source.callSiteRef}`,
    );
    if (relationCompletion === undefined) {
      gaps.push(observedCompletionGap(
        "completion_work_unsatisfied",
        "static relation completion is missing",
        [sourceReadRef, raw.observationRef],
      ));
    } else if (relationCompletion.disposition.state === "unsupported") {
      if (
        relationCompletion.disposition.reason
          !== "static-selected completion witness is not yet reviewed"
      ) {
        gaps.push(observedCompletionGap(
          "completion_work_unsatisfied",
          "legacy static relation completion reason is invalid",
          [sourceReadRef, raw.observationRef],
        ));
      } else {
        gaps.push(observedCompletionGap(
          "completion_work_unsatisfied",
          "legacy unsupported static relation completion cannot witness judge=false",
          [sourceReadRef, raw.observationRef],
        ));
      }
    } else if (requestedDeclaration !== null) {
      const expectedRelation = deriveTsJsStaticRelationCompletionItem(
        raw,
        requestedDeclaration,
        sharedReadAdmitted,
      );
      if (
        relationCompletion.disposition.state
          !== expectedRelation.disposition.state
        || !sameStringArray(
          relationCompletion.disposition.evidenceRefs,
          expectedRelation.disposition.evidenceRefs,
        )
      ) {
        gaps.push(observedCompletionGap(
          "completion_work_unsatisfied",
          "static relation completion disposition or evidence does not match the typed table",
          [sourceReadRef, raw.observationRef],
        ));
      }
    }
  }

  if (
    episode.remainingObligations === undefined
    || episode.remainingObligations.length !== 0
    || episode.localCandidateCursor === undefined
    || episode.localCandidateCursor.state !== "closed"
    || episode.localCandidateCursor.pendingRelationRef !== source.pendingRelationRef
    || !enumerationClosed(state as unknown as MultiStepState)
  ) {
    gaps.push(observedCompletionGap(
      "work_state_open",
      "static-selected read requires explicit closed cursor and empty pending work",
      [
        sourceReadRef,
        ...(episode.localCandidateCursor?.evidenceRefs ?? []),
      ],
    ));
  }

  if (requestedMembers.length !== 1) {
    gaps.push(observedCompletionGap(
      "requested_target_mapping_invalid",
      "requested declaration does not map to exactly one same-module typed member",
      [sourceReadRef, raw.callableTable.tableRef, source.requestedDeclarationRef],
    ));
  } else if (selectedIdentity !== null && requestedIdentity !== null) {
    if (selectedIdentity.moduleRef !== requestedIdentity.moduleRef) {
      gaps.push(observedCompletionGap(
        "requested_target_mapping_invalid",
        "requested declaration is not a member of the selected closed module",
        [sourceReadRef, raw.callableTable.tableRef],
      ));
    } else if (selectedIdentity.declarationRef === requestedIdentity.declarationRef) {
      gaps.push(observedCompletionGap(
        "static_selected_relation_not_distinct",
        "selected and requested declarations are the same typed member",
        [
          sourceReadRef,
          raw.observationRef,
          selectedIdentity.declarationRef,
        ],
      ));
    }
  }

  if (
    state.terminalKind !== "judge"
    || state.terminalJudgement !== "judge=false"
  ) {
    gaps.push(observedCompletionGap(
      "completion_work_unsatisfied",
      "static-selected witness is only applicable to terminal judge=false",
      [sourceReadRef, raw.observationRef, raw.callSiteRef],
    ));
  }

  const uniqueGaps = gaps.filter((gap, index) =>
    gaps.findIndex(candidate =>
      candidate.code === gap.code
      && candidate.reason === gap.reason
      && candidate.kind === gap.kind
      && candidate.subjectRef === gap.subjectRef
      && sameStringArray(candidate.evidenceRefs, gap.evidenceRefs)) === index);

  if (uniqueGaps.length > 0) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: uniqueRefs([
        sourceReadRef,
        ...uniqueGaps.flatMap(gap => gap.evidenceRefs),
      ]),
      gaps: uniqueGaps,
    };
  }

  return {
    status: "supported",
    producer_backed: true,
    evidenceRefs: uniqueRefs([
      sourceReadRef,
      raw.observationRef,
      ...readRecords.map(record => record.id),
      raw.callableTable.tableRef,
      ...(selectedMember === undefined ? [] : [selectedMember.initializerRef]),
      ...(selectedIdentity === null ? [] : [selectedIdentity.declarationRef]),
      ...(requestedMember === null ? [] : [requestedMember.initializerRef]),
      ...(requestedIdentity === null ? [] : [requestedIdentity.declarationRef]),
    ]),
    gaps: [],
  };
}

export function assessTsJsObservedTargetMismatchCompletion(
  episodes: readonly RelationStepEpisode[],
  state: TsJsObservedCompletionState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): TsJsObservedDynamicCompletionAssessment {
  const executed = executedEpisodesOf(
    state as unknown as MultiStepState,
    episodes,
  );
  const producerEpisodes = executed.filter(episode =>
    (episode.receipts ?? []).some(receipt =>
      receipt.producerSource?.kind === "nnanything.tsjs.target-mismatch-source.v1"));
  if (producerEpisodes.length === 0) {
    return {
      status: "not_applicable",
      producer_backed: false,
      evidenceRefs: [],
      gaps: [],
    };
  }
  if (producerEpisodes.length !== 1) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: [],
      gaps: [observedCompletionGap(
        "producer_branch_ambiguous",
        `target-mismatch read requires one producer-backed episode, got ${producerEpisodes.length}`,
      )],
    };
  }
  const episode = producerEpisodes[0]!;
  const producerReceipts = (episode.receipts ?? []).filter(
    receipt =>
      receipt.producerSource?.kind === "nnanything.tsjs.target-mismatch-source.v1",
  );
  if (producerReceipts.length !== 1) {
    return {
      status: "incomplete",
      producer_backed: true,
      evidenceRefs: episode.evidenceRefs,
      gaps: [observedCompletionGap(
        "producer_branch_ambiguous",
        `target-mismatch episode requires one producer receipt, got ${producerReceipts.length}`,
      )],
    };
  }
  const receipt = producerReceipts[0]!;
  const source = receipt.producerSource;
  if (source?.kind !== "nnanything.tsjs.target-mismatch-source.v1") {
    return {
      status: "not_applicable",
      producer_backed: false,
      evidenceRefs: [],
      gaps: [],
    };
  }
  const raw = source.rawObservation;
  const [entryReceipt, boundReceipt, targetReceipt] = raw.sourceReadReceipts;
  const gaps: TsJsObservedCompletionGap[] = [];
  const requested = raw.requestedDeclaration;
  const bound = raw.boundDeclaration;
  const currentRelation = episode.currentRelation;
  const currentBinding = currentRelation?.binding.state === "known"
    ? currentRelation.binding.value
    : null;
  const contextRelation = state.context.currentRelation?.binding.state === "known"
    ? state.context.currentRelation.binding.value
    : null;
  const requestedDeclaration = episode.requestedDeclaration ?? null;

  if (
    state.context.stepId !== episode.stepId
    || state.context.requestRef !== episode.requestId
    || state.context.goal.targetRef !== episode.targetRef
    || source.sampleId !== episode.sampleId
    || source.requestRef !== episode.requestId
    || source.stepId !== episode.stepId
    || source.fromStepId !== (receipt.fromStepId ?? null)
    || source.callSiteRef !== episode.callSiteRef
    || source.callSiteRef !== currentRelation?.callSiteRef
    || source.callSiteRef !== contextRelation?.callSiteRef
    || source.pendingRelationRef !== episode.pendingRelationRef
    || source.pendingRelationRef !== currentRelation?.pendingRelationRef
    || source.pendingRelationRef !== receipt.pendingRelationRef
    || source.requestedDeclarationRef !== episode.targetRef
    || source.requestedModuleRef !== (requestedDeclaration?.moduleRef ?? null)
    || targetReceipt?.receiptId !== receipt.receiptId
  ) {
    gaps.push(observedCompletionGap(
      "producer_binding_mismatch",
      "target-mismatch producer source does not match the exact request/event/episode tuple",
      [episode.callSiteRef ?? ""],
    ));
  }

  for (const read of [entryReceipt, boundReceipt, targetReceipt]) {
    if (read === undefined) {
      gaps.push(observedCompletionGap(
        "read_record_missing",
        "target-mismatch source read receipt is absent",
        [],
      ));
      continue;
    }
    const readRecords = initialEvidence.filter(record =>
      record.validity === "valid"
      && record.payload.kind === "source_read_receipt"
      && record.id === read.receiptId);
    if (readRecords.length !== 1) {
      gaps.push(observedCompletionGap(
        "read_record_missing",
        `target-mismatch completion requires one admitted read record for ${read.receiptId}`,
        [read.receiptId],
      ));
      continue;
    }
    const record = readRecords[0]!;
    if (
      record.payload.kind !== "source_read_receipt"
      || record.payload.callSiteRef !== source.callSiteRef
      || record.payload.requestRef !== source.requestRef
      || record.payload.stepId !== source.stepId
      || record.payload.requestedDeclarationRef !== source.requestedDeclarationRef
      || record.payload.requestedModuleRef !== source.requestedModuleRef
      || record.payload.pendingRelationRef !== source.pendingRelationRef
      || !sameStringArray(record.payload.resultRefs, read.result)
      || !sameStringArray(
        (record.payload.modules ?? []).map(module => module.file),
        read.modules.map(module => module.file),
      )
    ) {
      gaps.push(observedCompletionGap(
        "read_record_mismatch",
        `admitted target-mismatch read record does not retain the producer tuple for ${read.receiptId}`,
        [read.receiptId],
      ));
    }
  }

  if (
    currentBinding === null
    || currentBinding === undefined
    || contextRelation === null
    || contextRelation === undefined
    || currentBinding.bindingMode !== "bound"
    || contextRelation.bindingMode !== "bound"
    || currentBinding.resolution.status !== "resolved"
    || contextRelation.resolution.status !== "resolved"
    || currentBinding.resolution.declarationRef !== bound.declarationRef
    || contextRelation.resolution.declarationRef !== bound.declarationRef
    || currentBinding.resolution.moduleRef !== bound.moduleRef
    || contextRelation.resolution.moduleRef !== bound.moduleRef
    || raw.callSiteBinding.resolution.declarationRef !== bound.declarationRef
    || raw.callSiteBinding.resolution.moduleRef !== bound.moduleRef
  ) {
    gaps.push(observedCompletionGap(
      "target_mismatch_binding_invalid",
      "target-mismatch call-site binding does not resolve to the observed bound declaration",
      [bound.readRef, raw.observationRef],
    ));
  }

  if (
    bound.name !== requested.name
    || sameModulePath(bound.moduleRef, requested.moduleRef)
    || bound.declarationRef === requested.declarationRef
    || bound.readRef !== boundReceipt?.receiptId
    || requested.readRef !== targetReceipt?.receiptId
  ) {
    gaps.push(observedCompletionGap(
      "target_mismatch_declaration_invalid",
      "same-name different-module target mismatch is not established by the observed declarations",
      [bound.readRef, requested.readRef],
    ));
  }

  const edge = raw.importEdge;
  const observedEdge = (episode.observedBindings ?? []).find(
    candidate => candidate.edgeRef === edge.edgeRef,
  );
  if (
    observedEdge === undefined
    || observedEdge.edgeKind !== "import"
    || edge.edgeKind !== "import"
    || observedEdge.targetName !== requested.name
    || observedEdge.targetName !== edge.targetName
    || observedEdge.sourceName !== edge.sourceName
    || observedEdge.sourceModule.state !== "known"
    || observedEdge.targetModule.state !== "known"
    || !sameModulePath(observedEdge.targetModule.value ?? null, `mod:${episode.entryFile}`)
    || !sameModulePath(observedEdge.sourceModule.value ?? null, bound.moduleRef)
  ) {
    gaps.push(observedCompletionGap(
      "target_mismatch_edge_invalid",
      "target-mismatch import edge does not join the call-site binding and requested target",
      edge.evidenceRefs,
    ));
  }
  const observedDeclarations = episode.observedDeclarations ?? [];
  if (
    !observedDeclarations.some(declaration =>
      declaration.declarationRef === bound.declarationRef
      && declaration.moduleRef === bound.moduleRef
      && declaration.name === bound.name)
    || !observedDeclarations.some(declaration =>
      declaration.declarationRef === requested.declarationRef
      && declaration.moduleRef === requested.moduleRef
      && declaration.name === requested.name)
  ) {
    gaps.push(observedCompletionGap(
      "target_mismatch_declaration_invalid",
      "target-mismatch declarations are not present in the executed episode observations",
      [bound.readRef, requested.readRef],
    ));
  }

  const completionWork = source.completionWork;
  if (completionWork === undefined) {
    gaps.push(observedCompletionGap(
      "completion_work_missing",
      "target-mismatch episode has no completionWork",
      [targetReceipt?.receiptId ?? ""],
    ));
  } else {
    const derivation = deriveTsJsTargetMismatchCompletionRequirements({
      observation: raw,
    });
    for (const gap of derivation.gaps) {
      gaps.push(observedCompletionGap(
        "completion_requirements_invalid",
        gap.reason,
        gap.subjectRef === null ? [] : [gap.subjectRef],
      ));
    }
    const expected = new Map(
      derivation.requirements.map(requirement => [
        `${requirement.kind}\u0000${requirement.subjectRef}`,
        requirement,
      ]),
    );
    const actual = new Map<string, typeof completionWork.items[number]>();
    for (const item of completionWork.items) {
      const key = `${item.kind}\u0000${item.subjectRef}`;
      if (actual.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_duplicate_item",
          `target-mismatch completionWork repeats ${item.kind}:${item.subjectRef}`,
          item.disposition.evidenceRefs,
          item,
        ));
        continue;
      }
      actual.set(key, item);
    }
    for (const [key, requirement] of expected) {
      if (!actual.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_omits_required_item",
          `target-mismatch completionWork omits ${requirement.kind}:${requirement.subjectRef}`,
          [targetReceipt?.receiptId ?? ""],
          requirement,
        ));
      }
    }
    for (const [key, item] of actual) {
      if (!expected.has(key)) {
        gaps.push(observedCompletionGap(
          "completion_work_unexpected_item",
          `target-mismatch completionWork contains unexpected ${item.kind}:${item.subjectRef}`,
          item.disposition.evidenceRefs,
          item,
        ));
      }
    }
    for (const [key, item] of actual) {
      if (item.disposition.state !== "satisfied") {
        gaps.push(observedCompletionGap(
          "completion_work_unsatisfied",
          `target-mismatch completionWork item ${key} is not satisfied`,
          item.disposition.evidenceRefs,
          item,
        ));
        continue;
      }
      if (
        item.kind === "source_read"
        && !raw.sourceReadReceipts.some(read =>
          read.receiptId === item.subjectRef
          || read.modules.some(module => module.file === item.subjectRef))
      ) {
        gaps.push(observedCompletionGap(
          "completion_evidence_invalid",
          `target-mismatch source read ${item.subjectRef} does not cite an admitted receipt`,
          item.disposition.evidenceRefs,
          item,
        ));
      }
    }
  }

  if (
    episode.remainingObligations === undefined
    || episode.remainingObligations.length !== 0
    || episode.localCandidateCursor === undefined
    || episode.localCandidateCursor.state !== "closed"
    || !enumerationClosed(state as unknown as MultiStepState)
  ) {
    gaps.push(observedCompletionGap(
      "work_state_open",
      "target-mismatch read requires explicit closed cursor and empty pending work",
      [...(episode.localCandidateCursor?.evidenceRefs ?? [])],
    ));
  }

  const uniqueGaps = gaps.filter((gap, index) =>
    gaps.findIndex(candidate =>
      candidate.code === gap.code
      && candidate.reason === gap.reason
      && candidate.kind === gap.kind
      && candidate.subjectRef === gap.subjectRef
      && sameStringArray(candidate.evidenceRefs, gap.evidenceRefs)) === index);
  const evidence = uniqueRefs([
    entryReceipt?.receiptId ?? "",
    boundReceipt?.receiptId ?? "",
    targetReceipt?.receiptId ?? "",
    ...bound.evidenceRefs,
    ...requested.evidenceRefs,
  ].filter(ref => ref.length > 0));
  return {
    status: uniqueGaps.length === 0 ? "supported" : "incomplete",
    producer_backed: true,
    evidenceRefs: uniqueGaps.length === 0
      ? evidence
      : uniqueRefs([...evidence, ...uniqueGaps.flatMap(gap => gap.evidenceRefs)]),
    gaps: uniqueGaps,
  };
}

function negativeShadowWitness(
  episodes: readonly RelationStepEpisode[],
  state: MultiStepState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): readonly string[] {
  if (!enumerationClosed(state)) return [];
  for (const episode of executedEpisodesOf(state, episodes)) {
    const currentRelation = episode.currentRelation;
    const binding = currentRelation?.binding.state === "known"
      ? currentRelation.binding.value
      : null;
    if (binding === null || binding === undefined || binding.role !== "shadow" || binding.bindingMode !== "bound") continue;
    if (binding.resolution.status !== "resolved" || binding.resolution.declarationRef.length === 0) continue;
    const declarationRef = binding.resolution.declarationRef;
    const shadowDeclaration = (episode.observedDeclarations ?? []).find(
      declaration => declaration.role === "shadow" && declaration.declarationRef === declarationRef);
    if (shadowDeclaration === undefined) continue;
    const shadowFact = (episode.shadowFacts ?? []).find(
      fact => fact.declarationRef === declarationRef);
    if (shadowFact === undefined) continue;
    const requestModuleRef = episode.requestedDeclaration?.moduleRef ?? null;
    const shadowModuleRef = shadowDeclaration.moduleRef;
    if (
      requestModuleRef === null
      || shadowModuleRef === null
      || sameModulePath(requestModuleRef, shadowModuleRef)
    ) continue;
    const importBinding = (episode.observedBindings ?? []).find(edge =>
      edge.edgeKind === "import"
      && edge.targetModule.state === "known"
      && sameModulePath(edge.targetModule.value ?? null, shadowModuleRef));
    if (importBinding === undefined) continue;
    const bindingRefs = new Set<string>([
      ...binding.evidenceRefs,
      ...binding.resolution.evidenceRefs,
    ]);
    const readRecord = initialEvidence.find(record =>
      record.validity === "valid"
      && record.payload.kind === "source_read_receipt"
      && bindingRefs.has(record.id));
    const importRecord = initialEvidence.find(record =>
      record.validity === "valid"
      && record.payload.kind === "import_binding_observation"
      && record.payload.edgeRef === importBinding.edgeRef);
    if (readRecord === undefined || importRecord === undefined) continue;
    return uniqueRefs([readRecord.id, importRecord.id]);
  }
  return [];
}

function dynamicUndecidableWitness(
  episodes: readonly RelationStepEpisode[],
  state: MultiStepState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): readonly string[] {
  const observedSourceAssessment = assessTsJsObservedDynamicCompletion(
    episodes,
    state,
    initialEvidence,
  );
  if (observedSourceAssessment.producer_backed) {
    return observedSourceAssessment.status === "supported"
      ? observedSourceAssessment.evidenceRefs
      : [];
  }
  if (!enumerationClosed(state)) return [];
  for (const episode of executedEpisodesOf(state, episodes)) {
    const currentRelation = episode.currentRelation;
    const binding = currentRelation?.binding.state === "known"
      ? currentRelation.binding.value
      : null;
    if (binding === null || binding === undefined || binding.bindingMode !== "dynamic") continue;
    if (
      binding.resolution.status !== "dynamic"
      || binding.resolution.reason !== "dynamic_undecidable"
    ) continue;
    if (episode.sourceContent?.state !== "not_requested") continue;
    if (episode.coverage?.note !== "runtime_dynamic_selector") continue;
    if (episode.coverage.targetModuleReached !== false) continue;
    const bindingRefs = new Set<string>([
      ...binding.evidenceRefs,
      ...binding.resolution.evidenceRefs,
    ]);
    const readRecord = initialEvidence.find(record =>
      record.validity === "valid"
      && record.payload.kind === "source_read_receipt"
      && bindingRefs.has(record.id));
    if (readRecord === undefined) continue;
    if (!binding.resolution.evidenceRefs.includes(readRecord.id)) continue;
    const localFacts = observedLocalFactsOf(episode);
    const admittedReadRefs = new Set(initialEvidence
      .filter(record => record.validity === "valid" && record.payload.kind === "source_read_receipt")
      .map(record => record.id));
    const roleReadRef = (role: TsJsObservedLocalFact["role"]): string | null => {
      const facts = localFacts.filter(fact => fact.role === role && fact.state === "known");
      if (facts.length !== 1) return null;
      const fact = facts[0]!;
      const refs = uniqueRefs(fact.evidenceRefs.filter(ref =>
        admittedReadRefs.has(ref)
        && bindingRefs.has(ref)
        && binding.resolution.evidenceRefs.includes(ref)
      ));
      return refs.length === 1 ? refs[0]! : null;
    };
    const tableRef = roleReadRef("selector_candidate_table");
    const runtimeRef = roleReadRef("runtime_selector_dependency");
    if (tableRef === null || runtimeRef === null || tableRef !== runtimeRef) continue;
    return [tableRef];
  }
  return [];
}

function targetMismatchWitness(
  episodes: readonly RelationStepEpisode[],
  state: MultiStepState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): readonly string[] {
  const assessment = assessTsJsObservedTargetMismatchCompletion(
    episodes,
    state,
    initialEvidence,
  );
  return assessment.producer_backed && assessment.status === "supported"
    ? assessment.evidenceRefs
    : [];
}

function staticSelectedMismatchWitness(
  episodes: readonly RelationStepEpisode[],
  state: MultiStepState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): readonly string[] {
  const assessment = assessTsJsObservedStaticSelectedRead(
    episodes,
    state,
    initialEvidence,
  );
  return assessment.producer_backed && assessment.status === "supported"
    ? assessment.evidenceRefs
    : [];
}

function lexicalMismatchWitness(
  episodes: readonly RelationStepEpisode[],
  state: MultiStepState,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): readonly string[] {
  const assessment = assessTsJsLexicalCompletion(
    episodes,
    state,
    initialEvidence,
  );
  return assessment.producer_backed
    && assessment.status === "supported"
    && assessment.relationMatchesRequested === false
    ? assessment.evidenceRefs
    : [];
}

function rootCompletionOf(
  episodes: readonly RelationStepEpisode[],
  state: MultiStepState,
  evidence: readonly { readonly id: string; readonly stateRef: string; readonly validity: string }[],
  goal: DecisionGoal,
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): TsJsRootCompletion {
  const predicted = rootTerminalPrediction(state);
  const structural = evaluateMultiStepRoot(state, evidence, goal, episodes, initialEvidence);
  const availableRefs = [...structural.evidenceRefs];
  if (state.computedObserveKind === "constant_computed_property_v1") {
    return {
      predictedJudgement: predicted,
      positiveRootSatisfied: false,
      positiveRootGaps: [{
        code: "A2_COMPLETION_WITNESS_NOT_IMPLEMENTED",
        refs: availableRefs,
      }],
      queryCompletion: "incomplete",
      evidenceRefs: availableRefs,
    };
  }
  const missingGap: TsJsRootGap = { code: "ROOT_EVIDENCE_MISSING", refs: availableRefs };
  if (!state.terminal) {
    return {
      predictedJudgement: predicted,
      positiveRootSatisfied: false,
      positiveRootGaps: [missingGap],
      queryCompletion: "incomplete",
      evidenceRefs: availableRefs,
    };
  }
  if (state.terminalKind === "control_return") {
    return {
      predictedJudgement: null,
      positiveRootSatisfied: false,
      positiveRootGaps: [{ code: "NO_POSITIVE_RELATION_ANSWER", refs: [] }],
      queryCompletion: "returned_unresolved",
      evidenceRefs: availableRefs,
    };
  }
  if (state.terminalKind === "judge" && state.terminalJudgement === "judge=true") {
    return structural.result === "satisfied"
      ? {
          predictedJudgement: "true",
          positiveRootSatisfied: true,
          positiveRootGaps: [],
          queryCompletion: "complete_true",
          evidenceRefs: availableRefs,
        }
      : {
          predictedJudgement: "true",
          positiveRootSatisfied: false,
          positiveRootGaps: [missingGap],
          queryCompletion: "incomplete",
          evidenceRefs: availableRefs,
        };
  }
  if (state.terminalKind === "judge" && state.terminalJudgement === "judge=false") {
    const lexical = lexicalMismatchWitness(episodes, state, initialEvidence);
    const shadow = lexical.length > 0
      ? []
      : negativeShadowWitness(episodes, state, initialEvidence);
    const negative = lexical.length > 0
      ? lexical
      : shadow.length > 0
        ? shadow
        : targetMismatchWitness(episodes, state, initialEvidence);
    const completed = negative.length > 0
      ? negative
      : staticSelectedMismatchWitness(episodes, state, initialEvidence);
    if (completed.length === 0) {
      return {
        predictedJudgement: "false",
        positiveRootSatisfied: false,
        positiveRootGaps: [missingGap],
        queryCompletion: "incomplete",
        evidenceRefs: availableRefs,
      };
    }
    return {
      predictedJudgement: "false",
      positiveRootSatisfied: false,
      positiveRootGaps: [{ code: "POSITIVE_RELATION_NOT_ESTABLISHED", refs: completed }],
      queryCompletion: "complete_false",
      evidenceRefs: completed,
    };
  }
  if (state.terminalKind === "judge" && state.terminalJudgement === "judge=unknown") {
    const dynamic = dynamicUndecidableWitness(episodes, state, initialEvidence);
    if (dynamic.length === 0) {
      return {
        predictedJudgement: "unknown",
        positiveRootSatisfied: false,
        positiveRootGaps: [missingGap],
        queryCompletion: "incomplete",
        evidenceRefs: availableRefs,
      };
    }
    return {
      predictedJudgement: "unknown",
      positiveRootSatisfied: false,
      positiveRootGaps: [{ code: "POSITIVE_RELATION_NOT_DECIDABLE", refs: dynamic }],
      queryCompletion: "complete_unknown",
      evidenceRefs: dynamic,
    };
  }
  return {
    predictedJudgement: predicted,
    positiveRootSatisfied: false,
    positiveRootGaps: [missingGap],
    queryCompletion: "incomplete",
    evidenceRefs: availableRefs,
  };
}

/**
 * Root evaluation for the multi-step request. The request root is satisfied
 * only when the accumulated real read evidence backs a terminal outcome. A
 * selected action alone never satisfies the root.
 */
function evaluateMultiStepRoot(
  state: MultiStepState,
  evidence: readonly { readonly id: string; readonly stateRef: string; readonly validity: string }[],
  goal: DecisionGoal,
  episodes: readonly RelationStepEpisode[],
  initialEvidence: readonly TsJsInitialEvidenceRecord[],
): StructuralRootEvaluation {
  if (state.computedObserveKind === "constant_computed_property_v1") {
    return {
      result: "unsatisfied",
      satisfaction: 0,
      necessaryConditionsMet: false,
      evidenceRefs: evidence
        .filter(item => item.validity === "valid")
        .map(item => item.id),
    };
  }
  if (!state.terminal) {
    return {
      result: "unsatisfied",
      satisfaction: 0,
      necessaryConditionsMet: false,
      evidenceRefs: [],
    };
  }
  const lexical = assessTsJsLexicalCompletion(episodes, state, initialEvidence);
  if (lexical.producer_backed) {
    const validIds = new Set(
      evidence
        .filter(item => item.validity === "valid")
        .map(item => item.id),
    );
    const evidenceRefs = lexical.evidenceRefs.filter(id => validIds.has(id));
    const verified = state.terminalKind === "judge"
      && state.terminalJudgement === "judge=true"
      && lexical.status === "supported"
      && lexical.relationMatchesRequested === true
      && evidenceRefs.length > 0;
    return verified
      ? {
          result: "satisfied",
          satisfaction: 100,
          necessaryConditionsMet: true,
          evidenceRefs,
        }
      : {
          result: "unsatisfied",
          satisfaction: 0,
          necessaryConditionsMet: false,
          evidenceRefs,
        };
  }
  const realReads = [...state.readEvidenceRefs];
  const validIds = new Set(
    evidence
      .filter(item => item.validity === "valid" && realReads.includes(item.id))
      .map(item => item.id),
  );
  const evidenceRefs = realReads.filter(id => validIds.has(id));
  const terminalAccepts = state.terminalKind === "control_return"
    || (state.terminalKind === "judge" && state.terminalJudgement === "judge=true");
  const everyReadHasValidEvidence = state.readObservations.length > 0
    && state.readObservations.every(observation =>
      observation.evidenceRefs.some(ref => validIds.has(ref))
    );
  const everyBindingVerified = state.bindingVerifications.length > 0
    && state.bindingVerifications.every(verification => verification.verified);
  const everyRequiredEdgeVerified = goal.relation.edges.length > 0
    && goal.relation.edges.every(edgeCondition =>
      state.bindingVerifications.some(verification =>
        verification.phase === "executed"
        && verification.edgeRef === edgeCondition.edgeRef
        && verification.verified
        && sameBindingIdentity(verification.expectedBinding, edgeCondition.expectedBinding)));
  const targetReached = targetDeclarationReached(
    goal.relation,
    state.readObservations,
    state.bindingVerifications,
  );
  const expansionComplete =
    state.context.candidateGroup.enumeration === "complete"
    && state.context.localCandidateCursor?.state === "closed";
  const verified =
    terminalAccepts
    && evidenceRefs.length > 0
    && everyReadHasValidEvidence
    && everyBindingVerified
    && everyRequiredEdgeVerified
    && targetReached
    && expansionComplete;
  if (verified) {
    return {
      result: "satisfied",
      satisfaction: 100,
      necessaryConditionsMet: true,
      evidenceRefs,
    };
  }
  return {
    result: "unsatisfied",
    satisfaction: 0,
    necessaryConditionsMet: false,
    evidenceRefs,
  };
}

function multiStepPayloadOf(result: {
  readonly sourceResult: unknown;
}): MultiStepReceiptPayload | null {
  const source = result.sourceResult;
  if (source === null || typeof source !== "object" || !("tag" in source)) return null;
  const tagged = source as { tag: unknown; value: unknown };
  if (tagged.tag !== RECEIPT_TAG) return null;
  const value = tagged.value;
  if (typeof value !== "object" || value === null) return null;
  return value as MultiStepReceiptPayload;
}

async function loadTsJsMultiStepRuntime(packagePath: string) {
  const loaded = await loadUnifiedModelPackageFromFile(packagePath);
  assertRelationPackage(loaded.package);
  const binding = loaded.bind();
  const thresholds = await loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath);
  await loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath);
  return { binding, thresholds, encoderVersion: loaded.package.encoderVersion };
}

const multiStepSkills = [
  { id: MULTI_STEP_RELATION_JUDGE_SKILL_ID, version: "relation.judge.v1", capability: "relation.judge" },
  { id: MULTI_STEP_RELATION_READ_SKILL_ID, version: "relation.read.v1", capability: "relation.read" },
  { id: MULTI_STEP_RELATION_OBSERVE_SKILL_ID, version: "relation.observe.v1", capability: "relation.observe" },
  { id: MULTI_STEP_RELATION_CONTROL_SKILL_ID, version: "relation.control.v1", capability: "relation.control" },
].map(skill => ({
  ...skill, mode: "atomic", evaluatorId: MULTI_STEP_ROOT_EVALUATOR_ID,
  requiredEffects: ["read_only"], allowedEffects: ["read_only"],
  retry: "completed_no_effect", effectClass: "read_only",
} as const));
const multiStepEvaluator = {
  id: MULTI_STEP_ROOT_EVALUATOR_ID, goalType: "verify",
  thresholdContract: "0..100", allowsPartialSatisfaction: false,
} as const;
const multiStepSelector = { id: MULTI_STEP_ROOT_SELECTOR_ID, skillIds: multiStepSkills.map(skill => skill.id) };

function attachLocalCallProjection(episode: RelationStepEpisode, declaration: DeclarationIdentity): RelationStepEpisode {
  const edge = episode.observedBindings?.[0];
  const read = episode.receipts?.find(receipt => receipt.origin === "source_observation" && receipt.action === "read_source");
  if (edge?.edgeKind !== "local" || read === undefined || declaration.moduleRef === null) {
    throw new TypeError("local call projection requires the observed caller binding and source receipt");
  }
  return {
    ...episode,
    observedBindings: [{ ...edge,
      sourceModule: { state: "known", value: declaration.moduleRef, evidenceRefs: declaration.evidenceRefs },
      sourceContent: { state: "observed", resultRefs: [read.receiptId], reason: null, evidenceRefs: read.evidenceRefs },
      visibility: { state: "known", value: "reachable", evidenceRefs: declaration.evidenceRefs } }],
    observedDeclarations: [declaration],
  };
}

/** Supplies relation callbacks to the graph controller without invoking a relation runner. */
export async function loadTsJsObservedCallGraphRelations(packagePath: string) {
  const runtime = await loadTsJsMultiStepRuntime(packagePath);
  return {
    binding: runtime.binding,
    skills: multiStepSkills,
    evaluator: multiStepEvaluator,
    selector: multiStepSelector,
    prepare: (request: Omit<TsJsUnifiedMultiStepDecisionRequest, "packagePath">, localDeclaration?: DeclarationIdentity) =>
      prepareTsJsUnifiedMultiStep({ ...request, packagePath }, () => Promise.resolve(runtime), true, localDeclaration),
  };
}

/** A traversal keeps one saved model and its encoder resources for all admitted relation groups. */
export function createTsJsUnifiedMultiStepRunner(packagePath: string) {
  let runtime: ReturnType<typeof loadTsJsMultiStepRuntime> | undefined;
  return (request: Omit<TsJsUnifiedMultiStepDecisionRequest, "packagePath">) => runTsJsUnifiedMultiStepWithRuntime(
    { ...request, packagePath },
    () => (runtime ??= loadTsJsMultiStepRuntime(packagePath)),
  );
}

/** Drives a saved-model relation rollout through one recursive goal run. */
export function runTsJsUnifiedMultiStepDecision(
  request: TsJsUnifiedMultiStepDecisionRequest,
): Promise<TsJsUnifiedMultiStepDecisionResult> {
  return runTsJsUnifiedMultiStepWithRuntime(request, () => loadTsJsMultiStepRuntime(request.packagePath));
}

async function prepareTsJsUnifiedMultiStep(
  request: TsJsUnifiedMultiStepDecisionRequest,
  loadRuntime: () => ReturnType<typeof loadTsJsMultiStepRuntime>,
  continueObservedGraphRelation = false,
  localDeclaration?: DeclarationIdentity,
) {
  const grantedEffects = grantedSet(request.grantedEffects);
  if (!grantedEffects.has("read_only")) {
    throw new TypeError("tsjs unified multi-step decision requires the read_only effect");
  }
  if (!Array.isArray(request.episodes) || request.episodes.length === 0) {
    throw new TypeError("tsjs unified multi-step decision requires at least one episode");
  }

  const { binding, thresholds, encoderVersion } = await loadRuntime();

  const episodes = request.episodes;
  const sampleId = episodes[0]!.sampleId;
  if (episodes.some(episode => episode.sampleId !== sampleId)) {
    throw new TypeError("multi-step episodes must belong to one sample");
  }
  const sampleRequestId = episodes[0]!.requestId;
  if (episodes.some(episode => episode.requestId !== sampleRequestId)) {
    throw new TypeError("multi-step episodes must belong to one request");
  }
  validateA1ContinuationRequest(episodes);

  const startId = multiStepStartStepId(episodes);
  const startEpisode = episodes.find(episode => episode.stepId === startId)!;
  const startContext = relationStepContext(localDeclaration === undefined
    ? startEpisode : attachLocalCallProjection(startEpisode, localDeclaration));
  const initialStateValue: MultiStepState = {
    stateRef: `ms:${request.requestId}:${startContext.stepId}`,
    requestId: request.requestId,
    sampleId,
    stepSequence: [],
    context: startContext,
    ledger: [],
    readEvidenceRefs: [],
    realFacts: [],
    realModuleFacts: [],
    readObservations: [],
    bindingVerifications: [],
    followUpFailures: [],
    observeAdmissions: [],
    computedObserveKind: request.observe?.kind ?? null,
    terminal: false,
    terminalKind: null,
    terminalJudgement: "none",
    candidateGroupRef: startContext.candidateGroup.candidateGroupRef,
    lastCandidateRef: null,
    lastReceipt: null,
    lastPostState: null,
    nextStepId: null,
  };

  const admission = admitInitialEvidence(request.requestId, episodes);
  const admittedInitialEvidence = admission.initialObservation?.evidence ?? [];
  const initialEvidenceInvalidReasons = admission.invalidReasons;
  const admittedInitialObservation = {
    stateId: initialStateValue.stateRef,
    evidence: [...admittedInitialEvidence],
  };

  const relationCondition = relationTargetCondition(startEpisode, episodes);
  const rootGoal: DecisionGoal = {
    kind: "verify",
    targetRef: relationTargetRef(relationCondition),
    contextId: startContext.contextId,
    relation: relationCondition,
  };
  const rootBindings: DecisionBindings = {
    packageRef: binding.packageRef,
    modelId: binding.modelId,
    modelVersion: binding.version,
    contextId: startContext.contextId,
    grantedEffects: [...grantedEffects],
  };

  const adapter: MultiStepAdapter = {
    validateRequest: async (envelope: RecursiveGoalRequestEnvelope): Promise<
      ValidatedRequest<DecisionGoal, MultiStepState, DecisionBindings, MultiStepDecisionEvidence, DecisionEffect, MultiStepReceiptPayload, null>
    > => ({
      requestId: envelope.requestId,
      rootGoal,
      satisfactionThreshold: 100,
      rootBindings,
      state: initialStateValue,
      rootEvaluatorId: MULTI_STEP_ROOT_EVALUATOR_ID,
      rootSelectorId: MULTI_STEP_ROOT_SELECTOR_ID,
      ...(envelope.limits !== undefined ? { limits: envelope.limits } : {}),
      initialObservation: {
        stateId: admittedInitialObservation.stateId,
        evidence: [...admittedInitialObservation.evidence],
      },
      continuation: null,
    }),
    supports: (input: SupportsInput<DecisionGoal, DecisionBindings>) =>
      input.goal.kind === "verify"
      && (input.skill.id === MULTI_STEP_RELATION_JUDGE_SKILL_ID
        || input.skill.id === MULTI_STEP_RELATION_READ_SKILL_ID
        || input.skill.id === MULTI_STEP_RELATION_OBSERVE_SKILL_ID
        || input.skill.id === MULTI_STEP_RELATION_CONTROL_SKILL_ID),
    evaluate: async (input: EvaluationInput<DecisionGoal, MultiStepState, DecisionBindings, MultiStepDecisionEvidence>): Promise<EvaluationReceipt> => ({
      evaluatorId: MULTI_STEP_ROOT_EVALUATOR_ID,
      ...evaluateMultiStepRoot(
        input.state,
        input.evidence,
        input.goal,
        episodes,
        admittedInitialEvidence,
      ),
    }),
    select: async (input: SelectionInput<DecisionGoal, MultiStepState, DecisionBindings, MultiStepDecisionEvidence>): Promise<Selection> => {
      if (input.state.terminal) {
        return {
          kind: "defer",
          reason: `rollout reached terminal state ${String(input.state.terminalKind)} without satisfying the request root`,
        };
      }
      const scored = scoredCandidates(input.state.context, thresholds, binding.tensors);
      if (scored.length === 0) {
        return { kind: "defer", reason: "no finite candidates in the current candidate group" };
      }
      const chosen = chooseCandidate(input.state.context, scored);
      if (request.onStepSelection !== undefined) {
        request.onStepSelection(stepSelectionCaptureOf(
          request,
          binding,
          encoderVersion,
          input.state,
          scored,
          chosen,
        ));
      }
      const enabled = input.candidates.find(skill => skill.id === chosen.candidate.skillRef);
      if (enabled === undefined) {
        return {
          kind: "defer",
          reason: `candidate ${chosen.candidate.candidateRef} refers to a disabled skill`,
        };
      }
      return {
        kind: "selected",
        skillId: enabled.id,
        decision: {
          stateRef: input.state.stateRef,
          candidateGroupRef: input.state.candidateGroupRef,
          candidateRef: chosen.candidate.candidateRef,
          score: chosen.score,
        },
      };
    },
    derive: async (input: DerivationInput<DecisionGoal, MultiStepState, DecisionBindings, MultiStepDecisionEvidence, null>) => ({
      conditions: [],
      nextCursor: null,
      expansion: "closed",
    }),
    executeAtomic: async (input: AtomicInput<DecisionGoal, MultiStepState, DecisionBindings, MultiStepDecisionEvidence>) => {
      const state = input.state;
      const runId = `${request.requestId}:run:${state.context.stepId}`;
      const decision = input.decision;
      const score = decision?.score;
      const candidate = state.context.candidateGroup.candidates.find(item => item.candidateRef === decision?.candidateRef);
      if (decision?.stateRef !== state.stateRef || decision?.candidateGroupRef !== state.candidateGroupRef
        || candidate?.skillRef !== input.skill.id || typeof score !== "number" || !Number.isFinite(score)) {
        return multiStepAtomicFailure(
          runId,
          null,
          multiStepDiagnostic(
            "invalid_binding",
            "selection",
            "selected candidate does not belong to the current state, candidate group and skill",
          ),
        );
      }
      const chosen = { candidate, score };

      const stepId = state.context.stepId;
      const candidateRef = chosen.candidate.candidateRef;
      const optionSemantics = chosen.candidate.optionSemantics;
      const actionKind = candidateSemanticsAction(optionSemantics);
      const actionRef = `${request.requestId}:action:${stepId}:${actionKind}`;
      const receiptId = `${request.requestId}:receipt:${stepId}:${candidateRef}`;
      const postStateRef = `${state.stateRef}:post:${stepId}`;
      const pendingRelationRef = state.context.localCandidateCursor?.pendingRelationRef
        ?? state.context.goal.targetRef;
      const candidateChoice: TsJsUnifiedCandidateChoice = {
        candidateRef,
        skillRef: chosen.candidate.skillRef,
        optionSemantics,
        targetRef: chosen.candidate.targetRef,
        score: chosen.score,
      };

      let execution: TsJsUnifiedStepExecution;
      let nextEpisode: RelationStepEpisode | null = null;
      let executedSourceModuleForNext: string | null = null;
      let continuationMode = false;
      let executedCallSite: string | null = null;
      let bindingVerification: MultiStepBindingVerification | null = null;
      let readObservation: MultiStepReadObservation | null = null;
      let nextRealFacts = state.realFacts;
      let nextRealModuleFacts = state.realModuleFacts;
      let nextReadObservations = state.readObservations;
      let nextBindingVerifications = state.bindingVerifications;
      let nextFollowUpFailures = state.followUpFailures;
      let nextObserveAdmissions = state.observeAdmissions;
      let terminalKind: MultiStepState["terminalKind"] = null;
      let terminalJudgement: TsJsUnifiedTerminalJudgement = "none";
      let missingComputedNextEpisode = false;

      if (actionKind === "submit_read" || actionKind === "submit_observe") {
        const executor = request.executor;
        if (executor === null || executor === undefined) {
          return multiStepAtomicFailure(
            `${runId}:missing-executor`,
            null,
            multiStepDiagnostic(
              "execution_failed",
              "execution",
              `${MULTI_STEP_EXECUTOR_MISSING}: step ${stepId} selected ${optionSemantics} but no real executor was injected`,
              MULTI_STEP_EXECUTOR_MISSING,
            ),
          );
        }
        const computedObserve = actionKind === "submit_observe"
          && state.computedObserveKind === "constant_computed_property_v1";
        const currentEpisode = computedObserve
          ? episodes.find(episode => episode.stepId === stepId) ?? null
          : null;
        if (
          computedObserve
          && (
            request.observe?.kind !== "constant_computed_property_v1"
            || currentEpisode === null
          )
        ) {
          return multiStepAtomicFailure(
            `${runId}:computed-observe-request`,
            null,
            multiStepDiagnostic(
              "execution_failed",
              "execution",
              "computed observe requires the explicit readSet and current episode",
            ),
          );
        }
        const observeBridge = computedObserve && currentEpisode !== null
          ? multiStepObserveBridge({
              requestId: request.requestId,
              state,
              episode: currentEpisode,
              postStateRef,
            })
          : undefined;
        const readInput = multiStepReadInput(
          request.requestId,
          state,
          chosen.candidate,
          actionKind === "submit_read" ? "advance" : "observe",
          request.observe,
          observeBridge,
        );
        if (
          computedObserve
          && readInput.observe?.kind !== "constant_computed_property_v1"
        ) {
          return multiStepAtomicFailure(
            `${runId}:computed-observe-request`,
            null,
            multiStepDiagnostic(
              "execution_failed",
              "execution",
              "computed observe cannot fall back to legacy observe",
            ),
          );
        }
        execution = actionKind === "submit_read"
          ? await executor.read(readInput)
          : await executor.observe(readInput);
        if (execution.outcome === "failed") {
          const failure = execution.failure;
          return multiStepAtomicFailure(
            `${runId}:failed`,
            {
              stepId,
              candidateChoice,
              executionReceipt: {
                receiptId,
                action: actionKind,
                actionRef,
                candidateRef,
                terminalJudgement: "none",
                postStateRef,
                outcome: "failed",
                evidenceRefs: [],
                failure,
              },
              observedPostState: {
                stateRef: postStateRef,
                postStateRef,
                candidateRef,
                terminalJudgement: "none",
                observedFacts: [],
                candidateGroupRef: state.candidateGroupRef,
                cursorClosed: state.context.localCandidateCursor?.state === "closed",
              },
              nextStepId: null,
              previousActionRef: state.context.action.previousActionRef,
            },
            multiStepDiagnostic(
              "execution_failed",
              "execution",
              failure === null
                ? `step ${stepId} ${optionSemantics} read failed`
                : `${failure.code}: ${failure.message}`,
              failure?.nativeCode ?? failure?.code ?? null,
            ),
          );
        }
        if (computedObserve) {
          const observeRequest = readInput.observe;
          const projection = execution.observeProjection;
          const admittedEvidence = execution.observeEvidence;
          if (
            observeRequest?.kind !== "constant_computed_property_v1"
            || projection === undefined
            || admittedEvidence === undefined
          ) {
            return multiStepAtomicFailure(
              `${runId}:computed-observe-admission`,
              null,
              multiStepDiagnostic(
                "execution_failed",
                "execution",
                "computed observe did not return projection and admission evidence",
                "BRIDGE_ADMISSION_REJECTED",
              ),
            );
          }
          const projectionFailure = validateConstantObserveExecution(
            readInput,
            observeRequest,
            projection,
            admittedEvidence,
          );
          const existingAdmissionIds = new Set(
            state.observeAdmissions.map(record => record.id),
          );
          if (
            projectionFailure !== null
            || admittedEvidence.some(record =>
              record.stateRef !== postStateRef
              || record.validity !== "valid")
            || admittedEvidence.some(record => existingAdmissionIds.has(record.id))
          ) {
            return multiStepAtomicFailure(
              `${runId}:computed-observe-admission`,
              null,
              multiStepDiagnostic(
                "execution_failed",
                "execution",
                projectionFailure ?? "computed observe admission tuple conflicts",
                "BRIDGE_ADMISSION_REJECTED",
              ),
            );
          }
          nextObserveAdmissions = [
            ...state.observeAdmissions,
            ...admittedEvidence,
          ];
        }
        const binding = chosen.candidate.edgeRef !== null
          ? state.context.bindingEdges.find(edge => edge.edgeRef === chosen.candidate.edgeRef) ?? null
          : null;
        const executionModuleFacts = execution.moduleFacts
          ?? moduleFactsFromLegacyObservations(execution.observedFacts, readInput.moduleRef);
        const executionModuleRefs = uniqueStrings([
          ...(execution.coverage?.modules ?? []),
          ...executionModuleFacts.map(fact => fact.moduleRef),
          ...(readInput.moduleRef === null ? [] : [readInput.moduleRef]),
        ].flatMap(moduleRef => {
          const normalized = normalizeModulePath(moduleRef);
          return normalized === null ? [] : [normalized];
        }));
        let executedSourceModule = binding !== null && binding.sourceModule.state === "known"
          ? binding.sourceModule.value ?? null
          : null;
        if (execution.observeProjection !== undefined) {
          executedSourceModule =
            execution.observeProjection.observedDeclarations[0]?.moduleRef
            ?? executedSourceModule;
        }
        executedSourceModuleForNext = executedSourceModule;
        nextRealFacts = uniqueStrings([...state.realFacts, ...execution.observedFacts]);
        nextRealModuleFacts = uniqueModuleFacts([
          ...state.realModuleFacts,
          ...executionModuleFacts,
        ]);
        readObservation = {
          stepId,
          // The call-site producer covers its selected expression. Its read
          // receipt does not establish a module-wide set of binding facts.
          kind: computedObserve ? "computed_call_site" : "module",
          moduleRef: readInput.moduleRef,
          moduleRefs: executionModuleRefs,
          facts: execution.observedFacts,
          moduleFacts: executionModuleFacts,
          evidenceRefs: execution.evidenceRefs,
        };
        nextReadObservations = [...state.readObservations, readObservation];
        if (binding !== null) {
          bindingVerification = bindingVerificationForExecution(
            stepId,
            binding,
            execution,
            readInput.moduleRef,
            executionModuleFacts,
          );
          nextBindingVerifications = [...state.bindingVerifications, bindingVerification];
          if (!bindingVerification.verified) {
            terminalKind = "binding_failed";
          }
        }
        if (terminalKind === null) {
          const actionOptionSemantics = actionKind === "submit_read" ? "advance" : "observe";
          continuationMode = episodes.some(episode => episode.continuation !== undefined);
          executedCallSite = continuationMode
            ? execution.observeProjection?.producerSource.callSiteRef
              ?? execution.observeProjection?.currentRelation.callSiteRef
              ?? null
            : null;
          if (continuationMode) {
            nextEpisode = multiStepResolveContinuationEpisode(
              stepId,
              actionOptionSemantics,
              pendingRelationRef,
              executedCallSite,
              new Set(state.stepSequence),
              episodes,
            );
            if (nextEpisode !== null && !computedObserve) {
              throw new TypeError(
                "A1 topology continuation currently supports only computed observe steps",
              );
            }
          } else {
            nextEpisode = multiStepResolveNextEpisode(
              stepId,
              actionOptionSemantics,
              chosen.candidate.edgeRef,
              executedSourceModule,
              new Set(state.stepSequence),
              episodes,
            );
            const callSiteObservation = readInput.observe?.kind === "call_site" ? readInput.observe.targetRef : null;
            if (nextEpisode === null && continueObservedGraphRelation && (callSiteObservation !== null || binding !== null)) {
              executedCallSite = callSiteObservation;
              nextEpisode = {
                ...startEpisode,
                stepId: JSON.stringify([startId, state.ledger.length + 1]),
                previousExecution: { state: "not_observed", evidenceRefs: [] },
                observedBindings: state.context.bindingEdges,
                remainingObligations: (state.context.remainingObligations ?? []).filter(obligation => {
                  if (obligation.pendingRelationRef !== pendingRelationRef) return true;
                  if (obligation.kind === "advance") return obligation.ref !== binding?.edgeRef;
                  return !obligation.arguments.some(argument => argument.name === "target"
                    && argument.type === "call_site" && argument.valueRef === callSiteObservation);
                }),
              };
            }
          }
          if (nextEpisode === null) {
            if (computedObserve || continuationMode) {
              missingComputedNextEpisode = true;
            } else {
              terminalKind = "exhausted";
            }
          }
        }
        if (nextEpisode !== null) {
          const incompatibility = multiStepPreviousExecutionIncompatibility(nextEpisode, {
            requestId: sampleRequestId,
            stepId,
            pendingRelationRef,
            optionSemantics: actionKind === "submit_read" ? "advance" : "observe",
            targetRef: executedCallSite ?? executedSourceModule,
          });
          if (incompatibility !== null) {
            return multiStepAtomicFailure(
              `${runId}:previous-execution`,
              null,
              multiStepDiagnostic(
                "execution_failed",
                "execution",
                `incompatible previousExecution for ${nextEpisode.stepId}: ${incompatibility}`,
              ),
            );
          }
          const derived = deriveEpisodeFromRealFacts(
            nextEpisode,
            relationCondition,
            stepId,
            bindingVerification,
            nextRealFacts,
            nextRealModuleFacts,
            nextReadObservations,
            nextBindingVerifications,
            uniqueStrings([...state.readEvidenceRefs, ...execution.evidenceRefs]),
          );
          nextEpisode = derived.episode;
          if (execution.observeProjection !== undefined) {
            nextEpisode = mergeComputedObserveProjection(
              nextEpisode,
              execution.observeProjection,
            );
          }
          if (derived.followUpFailure !== null) {
            nextFollowUpFailures = [...state.followUpFailures, derived.followUpFailure];
            nextBindingVerifications = [
              ...nextBindingVerifications,
              derived.followUpFailure,
            ];
          }
          if (nextFollowUpFailures.length > 0) {
            terminalKind = "binding_failed";
          }
        }
      } else if (actionKind === "submit_control") {
        execution = {
          outcome: "success",
          observedFacts: [],
          evidenceRefs: [],
          coverage: null,
          failure: null,
        };
        terminalKind = optionSemantics === "RETURN" ? "control_return" : "control_defer";
      } else {
        execution = {
          outcome: "success",
          observedFacts: [],
          evidenceRefs: [],
          coverage: null,
          failure: null,
        };
        terminalKind = "judge";
        terminalJudgement = optionSemantics as TsJsUnifiedTerminalJudgement;
      }

      const executionReceipt: TsJsUnifiedExecutionReceipt = {
        receiptId,
        action: actionKind,
        actionRef,
        candidateRef,
        terminalJudgement: actionKind === "submit_terminal_judgement" ? terminalJudgement : "none",
        postStateRef,
        outcome: execution.outcome,
        evidenceRefs: execution.evidenceRefs,
        ...(execution.failure !== null ? { failure: execution.failure } : {}),
      };
      const observedPostState: TsJsUnifiedObservedPostState = {
        stateRef: postStateRef,
        postStateRef,
        candidateRef,
        terminalJudgement: executionReceipt.terminalJudgement,
        observedFacts: execution.observedFacts,
        candidateGroupRef: state.candidateGroupRef,
        cursorClosed: state.context.localCandidateCursor?.state === "closed",
      };

      if (missingComputedNextEpisode) {
        return multiStepAtomicFailure(
          `${runId}:next-episode-missing`,
          {
            stepId,
            candidateChoice,
            executionReceipt,
            observedPostState,
            nextStepId: null,
            previousActionRef: state.context.action.previousActionRef,
          },
          multiStepDiagnostic(
            "execution_failed",
            "derivation",
            `computed observe step ${stepId} has no linked next judge episode`,
            "NEXT_EPISODE_MISSING",
          ),
        );
      }

      const fromStepId = state.stepSequence.length === 0
        ? null
        : state.stepSequence[state.stepSequence.length - 1]!;
      const readEvidenceRefs = actionKind === "submit_read" || actionKind === "submit_observe"
        ? [...state.readEvidenceRefs, ...execution.evidenceRefs]
        : state.readEvidenceRefs;
      const realFacts = actionKind === "submit_read" || actionKind === "submit_observe"
        ? nextRealFacts
        : state.realFacts;
      const realModuleFacts = actionKind === "submit_read" || actionKind === "submit_observe"
        ? nextRealModuleFacts
        : state.realModuleFacts;
      const readObservations = actionKind === "submit_read" || actionKind === "submit_observe"
        ? nextReadObservations
        : state.readObservations;
      const bindingVerifications = actionKind === "submit_read" || actionKind === "submit_observe"
        ? nextBindingVerifications
        : state.bindingVerifications;
      const followUpFailures = actionKind === "submit_read" || actionKind === "submit_observe"
        ? nextFollowUpFailures
        : state.followUpFailures;
      const observeAdmissions = actionKind === "submit_observe"
        ? nextObserveAdmissions
        : state.observeAdmissions;

      let nextStepId: string | null = null;
      let nextStateValue: MultiStepState;
      if (terminalKind !== null || nextEpisode === null) {
        nextStateValue = {
          stateRef: postStateRef,
          requestId: state.requestId,
          sampleId: state.sampleId,
          stepSequence: state.stepSequence,
          context: state.context,
          ledger: state.ledger,
          readEvidenceRefs,
          realFacts,
          realModuleFacts,
          readObservations,
          bindingVerifications,
          followUpFailures,
          observeAdmissions,
          computedObserveKind: state.computedObserveKind,
          terminal: true,
          terminalKind: terminalKind ?? "exhausted",
          terminalJudgement,
          candidateGroupRef: state.candidateGroupRef,
          lastCandidateRef: candidateRef,
          lastReceipt: executionReceipt,
          lastPostState: observedPostState,
          nextStepId: null,
        };
      } else {
        const previousExecution: MultiStepPreviousExecution = {
          actionRef,
          receiptRef: receiptId,
          origin: "model_execution",
          fromStepId: stepId,
          pendingRelationRef,
          optionSemantics: actionKind === "submit_read" ? "advance" : "observe",
          targetRef: executedCallSite ?? executedSourceModuleForNext ?? chosen.candidate.targetRef ?? pendingRelationRef,
          outcome: "success",
          evidenceRefs: execution.evidenceRefs,
        };
        const nextContext = relationStepContext({
          ...nextEpisode,
          previousExecution: multiStepObservedPreviousExecution(previousExecution),
        });
        nextStepId = nextEpisode.stepId;
        nextStateValue = {
          stateRef: `ms:${request.requestId}:${nextContext.stepId}`,
          requestId: state.requestId,
          sampleId: state.sampleId,
          stepSequence: [...state.stepSequence, stepId],
          context: nextContext,
          ledger: state.ledger,
          readEvidenceRefs,
          realFacts,
          realModuleFacts,
          readObservations,
          bindingVerifications,
          followUpFailures,
          observeAdmissions,
          computedObserveKind: state.computedObserveKind,
          terminal: false,
          terminalKind: null,
          terminalJudgement: "none",
          candidateGroupRef: nextContext.candidateGroup.candidateGroupRef,
          lastCandidateRef: candidateRef,
          lastReceipt: executionReceipt,
          lastPostState: observedPostState,
          nextStepId,
        };
      }

      const ledgerEntry: MultiStepLedgerEntry = {
        stepId,
        requestRef: pendingRelationRef,
        pendingRelationRef,
        fromStepId,
        action: actionKind,
        optionSemantics,
        candidateRef,
        targetRef: chosen.candidate.targetRef,
        edgeRef: chosen.candidate.edgeRef,
        receiptId,
        actionRef,
        outcome: execution.outcome,
        evidenceRefs: execution.evidenceRefs,
        observedFacts: execution.observedFacts,
        observedModuleRef: readObservation?.moduleRef ?? null,
        bindingVerification,
        candidateChoice,
        executionReceipt,
        observedPostState,
        nextStepId,
      };
      nextStateValue = { ...nextStateValue, ledger: [...state.ledger, ledgerEntry] };

      const payload: MultiStepReceiptPayload = {
        stepId,
        candidateChoice,
        executionReceipt,
        observedPostState,
        nextStepId,
        previousActionRef: state.context.action.previousActionRef,
      };
      return {
        runId,
        executorInvoked: true,
        outcome: "succeeded",
        sourceResult: { tag: RECEIPT_TAG, value: payload },
        newState: { id: nextStateValue.stateRef, value: nextStateValue },
        evidence: execution.evidenceRefs.map(ref => ({
          id: ref,
          stateRef: nextStateValue.stateRef,
          payload: { evidenceRef: ref, candidateRef, postStateRef: nextStateValue.stateRef },
          validity: "valid" as const,
        })),
        executionErrors: [],
        verificationErrors: [],
        effect: {
          knowledge: "known",
          confirmedEffects: [{ effect: "read_only", source: "tsjs-unified-recursive" }],
          receiptRef: receiptId,
        },
      };
    },
    validateAtomicReceipt: (raw: unknown): AtomicReceipt<
      MultiStepState,
      MultiStepDecisionEvidence,
      DecisionEffect,
      MultiStepReceiptPayload
    > => readAtomicReceipt(raw, {
      state: value => value as MultiStepState,
      evidencePayload: readMultiStepEvidence,
      effectFact: readEffect,
      receiptPayload: value => value as MultiStepReceiptPayload,
    }),
    measureProgress: (input: {
      readonly goal: DecisionGoal;
      readonly before: MultiStepState;
      readonly after: MultiStepState;
      readonly previousEvaluation: EvaluationReceipt;
      readonly currentEvaluation: EvaluationReceipt;
    }): ProgressReceipt => {
      const improved = input.after.ledger.length > input.before.ledger.length;
      return { improved, reason: improved ? "facts_improved" : "none", comparable: true };
    },
  };

  const dependencies: RecursiveGoalDependencies<
    DecisionGoal,
    MultiStepState,
    DecisionBindings,
    MultiStepDecisionEvidence,
    DecisionEffect,
    MultiStepReceiptPayload,
    null
  > = {
    adapter,
    enabledSkills: multiStepSkills,
    enabledEvaluators: [multiStepEvaluator],
    selectors: [multiStepSelector],
    comparators: {
      sameGoal: (left, right) => jsonEqual(left, right),
      sameBindings: (left, right) => jsonEqual(left, right),
      sameFacts: (left, right) => jsonEqual(left.state.stepSequence, right.state.stepSequence),
    },
    grantedEffects,
  };

  const envelope: RecursiveGoalRequestEnvelope = {
    schema: "nnanything.recursive-goal.request.v1",
    requestId: request.requestId,
    rootGoal,
    satisfactionThreshold: 100,
    rootBindings,
    state: initialStateValue,
    rootEvaluatorId: MULTI_STEP_ROOT_EVALUATOR_ID,
    rootSelectorId: MULTI_STEP_ROOT_SELECTOR_ID,
    ...(request.limits === undefined ? {} : { limits: request.limits }),
    initialObservation: {
      stateId: admittedInitialObservation.stateId,
      evidence: [...admittedInitialObservation.evidence],
    },
  };

  const modelBinding = {
    packageRef: binding.packageRef,
    modelId: binding.modelId,
    version: binding.version,
    route: binding.route,
  };
  return {
    envelope, dependencies, modelBinding, sampleId, rootGoal, rootBindings, initialStateValue,
    admittedInitialEvidence, initialEvidenceInvalidReasons,
    assess: (state: MultiStepState, evidence: readonly EvidenceRecord<MultiStepDecisionEvidence>[]) =>
      rootCompletionOf(episodes, state, evidence, rootGoal, admittedInitialEvidence),
  };
}

async function runTsJsUnifiedMultiStepWithRuntime(
  request: TsJsUnifiedMultiStepDecisionRequest,
  loadRuntime: () => ReturnType<typeof loadTsJsMultiStepRuntime>,
): Promise<TsJsUnifiedMultiStepDecisionResult> {
  const {
    envelope, dependencies, modelBinding, sampleId, initialStateValue,
    admittedInitialEvidence, initialEvidenceInvalidReasons, assess,
  } = await prepareTsJsUnifiedMultiStep(request, loadRuntime);
  const recursiveGoal = await runRecursiveGoal(envelope, dependencies);
  if (recursiveGoal.kind !== "run_result") {
    return {
      modelBinding,
      recursiveGoal,
      sampleReceipt: { sampleId, steps: [] },
      steps: [],
      rootEvaluation: {
        state: "not_evaluated",
        reason: "binding_error",
        blockedByErrorId: null,
      },
      rootCompletion: assess(initialStateValue, []),
      admittedInitialEvidence,
      initialEvidenceInvalidReasons,
    };
  }

  const atomicResults = recursiveGoal.report.atomicResults;
  const payloads = atomicResults.flatMap(result => {
    const payload = multiStepPayloadOf(result);
    return payload === null ? [] : [{ result, payload }];
  });
  const steps: TsJsUnifiedStepSampleReceipt[] = payloads.map((entry, index) => {
    const receipt = entry.payload?.executionReceipt ?? null;
    const previous = index === 0 ? null : payloads[index - 1]!.payload?.executionReceipt?.receiptId ?? null;
    const next = index + 1 < payloads.length ? payloads[index + 1]!.payload : null;
    return {
      stepId: entry.payload?.stepId ?? entry.result.dispatchId,
      optionSemantics: entry.payload?.candidateChoice.optionSemantics ?? "unknown",
      targetRef: entry.payload?.candidateChoice.targetRef ?? null,
      postStepId: next?.stepId ?? null,
      actionRef: receipt?.actionRef ?? null,
      receipt: receipt === null ? null : { receiptId: receipt.receiptId, receiptRef: receipt.receiptId },
      previousExecutionReceiptId: previous,
      outcome: receipt?.outcome ?? "unknown",
    };
  });
  const stepResults: TsJsUnifiedMultiStepStepResult[] = payloads.flatMap(entry =>
    entry.payload === null
      ? []
      : [{
          stepId: entry.payload.stepId,
          candidateChoice: entry.payload.candidateChoice,
          executionReceipt: entry.payload.executionReceipt,
          observedPostState: entry.payload.observedPostState,
          nextStepId: entry.payload.nextStepId,
          previousActionRef: entry.payload.previousActionRef,
        }],
  );
  const finalState = recursiveGoal.report.states.at(-1)?.value ?? initialStateValue;
  const finalEvidence = recursiveGoal.report.evidence;

  return {
    modelBinding,
    recursiveGoal,
    sampleReceipt: { sampleId, steps },
    steps: stepResults,
    rootEvaluation: recursiveGoal.report.rootEvaluation,
    rootCompletion: assess(finalState, finalEvidence),
    admittedInitialEvidence,
    initialEvidenceInvalidReasons,
  };
}

function candidateSemanticsAction(
  optionSemantics: string,
): TsJsUnifiedExecutionReceipt["action"] {
  if (optionSemantics === "advance") return "submit_read";
  if (optionSemantics === "observe") return "submit_observe";
  if (optionSemantics === "DEFER" || optionSemantics === "RETURN") return "submit_control";
  return "submit_terminal_judgement";
}
