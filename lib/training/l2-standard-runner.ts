#!/usr/bin/env node
/**
 * Standard L2 training, data-validation, resume, evaluation, and sample-migration
 * runner (`validate-data | train | resume | evaluate | convert-samples`).
 *
 * Contract:
 * - Single shared runner across heads (`R | D | E | A`); no per-head copied `fit.py`.
 * - Pre-optimizer data gate (`validateStandardTrainingData`) runs before any device
 *   load or optimizer creation. `DATA_INVALID` exits non-zero with 0 steps and no
 *   candidate. `NO_LEARNED_ROWS` exits with 0 steps, no candidate, and preserves
 *   fixed rows.
 * - Reuses `runBackendFit` (`lib/training/l2-mlp-backend.ts` + `l2-gpu-bridge.py`),
 *   whose current supported optimizer is `full_batch_sgd` (`momentum: 0`). Reports
 *   this recipe explicitly and never claims silent equivalence with historical
 *   external `Adam` scripts.
 * - Every run (including failed, cancelled, resumed, and validation/evaluation-only
 *   runs) emits machine-readable `run-report.json` and human-readable `run-report.md`.
 */

import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { L2_HEADS } from "../adapters/l2/contracts.js";
import type {
  L2ComputeBackend,
  L2Head,
  L2TrainingEvent,
} from "../adapters/l2/contracts.js";
import {
  createHybridPackageResource,
  loadHybridPackageFromFile,
  saveHybridPackageAtomic,
  withUpdatedHeadParameters,
  type HybridPackageResource,
} from "./l2-hybrid-package.js";
import { readL2Checkpoint, runBackendFit } from "./l2-mlp-backend.js";
import {
  convertSamplesToUnifiedJsonl,
  validateStandardTrainingData,
  type DataGateValidationResult,
  type DataInvalidViolation,
  type StandardDataSourceDecl,
} from "./l2-standard-data-gate.js";
import {
  UNIFIED_DATA_ROW_SCHEMA,
  validateUnified64SlotTrainingData,
  type UnifiedDataGateConfig,
  type UnifiedDataGateResult,
  type UnifiedDataGateRow,
  type UnifiedDataGateViolation,
} from "./unified-data-gate.js";
import {
  UNIFIED_STUDENT_ROW_SCHEMA,
  STEPWISE_STUDENT_OBSERVATIONS_FILE,
  convertEpisodeToStudentGroup,
  loadStepwiseEpisodeFamily,
  loadEpisodeFamily,
  StepwiseStudentDataError,
  type StudentGroup,
} from "./unified-student-converter.js";
import {
  STEPWISE_SUPERVISION_FILE,
  convertGoldToSupervisionRow,
  loadStepwiseSupervisionFamily,
  loadGoldFamily,
  type SupervisionRow,
} from "./unified-supervision-converter.js";
import type { RelationStepEpisode } from "./unified-step-context-builder.js";
import type { EncodedGroup } from "./group-loss.js";
import { isLiteralSearchEncoder, type LiteralSearchEncoderVersion } from "./literal-search-encoder.js";
import { LITERAL_SEARCH_RESOURCES, validateLiteralSearchResources } from "./literal-search-package.js";
import { validateLiteralSearchTrainGroups } from "./literal-search-train-data.js";
import { VALUE_FLOW_EXPERIMENT_ID } from "./value-flow-relationship-adapter.js";
import {
  isValueFlowBranchEncoder, valueFlowBranchModelId, VALUE_FLOW_BRANCH_EXPERIMENT_ID, VALUE_FLOW_MIRRORED_EXPERIMENT_ID,
  VALUE_FLOW_SINGLE_SOURCE_ENCODER_VERSION, VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID,
  isValueFlowLocalParameterEncoder, VALUE_FLOW_LOCAL_PARAMETER_EXPERIMENT_ID, VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID,
  VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION, VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID,
  VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION, VALUE_FLOW_RETURN_ORIGIN_EXPERIMENT_ID,
} from "./value-flow-branch-encoder.js";
import {
  UNIFIED_TRAIN_CONFIG_SCHEMA,
  buildEncodedGroups,
  loadStudentRowsFile,
  loadSupervisionRowsFile,
  runUnifiedTraining,
  saveUnifiedTrainingCheckpoint,
  saveUnifiedTrainingCheckpointWithTiming,
  saveUnifiedTrainPackage,
  UnifiedTrainDataError,
  UnifiedWarmStartEpochZeroError,
  type UnifiedPackageReloadReceipt,
  type UnifiedTrainConfig,
  type UnifiedTrainReport,
  type UnifiedTrainingRunOptions,
  type UnifiedWarmStartSource,
} from "./unified-train-config.js";
import {
  UnifiedTrainingCheckpointError,
  loadUnifiedTrainingCheckpointFromFile,
  type UnifiedTrainingCheckpoint,
  type UnifiedWarmStartEpochZeroReceipt,
  type UnifiedWarmStartLineage,
} from "./unified-training-checkpoint.js";
import {
  loadUnifiedModelPackageFromFile,
  NAMED_DECLARATION_ENCODER_VERSION,
  NAMED_DECLARATION_MODEL_ID,
  NAMED_REEXPORT_ENCODER_VERSION,
  NAMED_REEXPORT_MODEL_ID,
  PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION,
  PYTHON_CALL_ENCODER_VERSION,
  PYTHON_CALL_MODEL_ID,
  PYTHON_LOCAL_VALUE_MODEL_ID,
  pythonAnalysisModel,
  PYTHON_STATIC_ALIAS_CONTEXT_FROZEN_VERSION,
  PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID,
  PYTHON_STATIC_ALIAS_TRAINED_VERSION,
  PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION,
  PYTHON_SYMBOL_CONTEXT_FROZEN_VERSION,
  PYTHON_SYMBOL_CONTEXT_MODEL_ID,
  PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION,
  PYTHON_SYMBOL_CONTEXT_TRAINED_VERSION,
  PYTHON_SYMBOL_ENCODER_VERSION,
  PYTHON_SYMBOL_FROZEN_VERSION,
  PYTHON_SYMBOL_MODEL_ID,
  PYTHON_SYMBOL_TRAINED_VERSION,
  RUST_CALL_RELATION_BALANCED_VERSION,
  RUST_CALL_RELATION_ENCODER_VERSION,
  RUST_CALL_RELATION_LEXICAL_FROZEN_VERSION,
  RUST_CALL_RELATION_LEXICAL_TRAINED_VERSION,
  RUST_CALL_RELATION_MODEL_ID,
  RUST_CALL_RELATION_PAIRED_VERSION,
  RUST_CALL_RELATION_TRAINED_VERSION,
  RUST_DECLARATION_ENCODER_VERSION,
  RUST_DECLARATION_MODEL_ID,
  RUST_DECLARATION_FROZEN_VERSION,
  RUST_DECLARATION_TRAINED_VERSIONS,
  RUST_DECLARATION_BALANCED_VERSION,
  RUST_DECLARATION_HEADER_CONTRAST_VERSION,
  RUST_DECLARATION_DOC_ENCODER_VERSION,
  RUST_DECLARATION_INNER_DOC_ENCODER_VERSION,
  RUST_DECLARATION_INNER_DOC_FROZEN_VERSION,
  RUST_DECLARATION_INNER_DOC_TRAINED_VERSION,
  RUST_DECLARATION_INNER_DOC_BALANCED_VERSION,
  RUST_DECLARATION_DOC_FROZEN_VERSION,
  RUST_DECLARATION_DOC_TRAINED_VERSION,
  RUST_DECLARATION_MACRO_REPLAY_VERSION,
  RUST_MODULE_LAYOUT_BALANCED_VERSION,
  RUST_MODULE_LAYOUT_ENCODER_VERSION,
  RUST_MODULE_LAYOUT_FROZEN_VERSION,
  RUST_MODULE_LAYOUT_MODEL_ID,
  RUST_MODULE_LAYOUT_TRAINED_VERSION,
  RUST_PINNED_CALL_BALANCED_VERSION,
  RUST_PINNED_CALL_ENCODER_VERSION,
  RUST_PINNED_CALL_FROZEN_VERSION,
  RUST_PINNED_CALL_MODEL_ID,
  RUST_PINNED_CALL_REFINED_VERSION,
  RUST_PINNED_CALL_STATE_ENCODER_VERSION,
  RUST_PINNED_CALL_STATE_FROZEN_VERSION,
  RUST_PINNED_CALL_STATE_TRAINED_VERSION,
  RUST_PINNED_CALL_TRAINED_VERSION,
  CPP_DECLARATION_ENCODER_VERSION,
  CPP_DECLARATION_MODEL_ID,
  CPP_DECLARATION_REPLAY_VERSION,
  CPP_DECLARATION_TRAINED_VERSION,
  CPP_DIRECT_CALL_ENCODER_VERSION,
  CPP_DIRECT_CALL_MODEL_ID,
  CPP_DIRECT_CALL_TRAINED_VERSION,
  CPP_LOCAL_ORIGIN_ENCODER_VERSION,
  CPP_LOCAL_ORIGIN_MODEL_ID,
  CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION,
  CPP_LOCAL_ORIGIN_ORDER_TRAINED_VERSION,
  CPP_LOCAL_ORIGIN_SCOPE_REPLAY_VERSION,
  CPP_LOCAL_ORIGIN_TEMPORAL_REPLAY_VERSION,
  CPP_LOCAL_ORIGIN_TRAINED_VERSION,
  CPP_LOCAL_SINK_BLOCK_ORDER_REPLAY_VERSION,
  CPP_LOCAL_SINK_COMPETITION_REPLAY_VERSION,
  CPP_LOCAL_SINK_ENCODER_VERSION,
  CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION,
  CPP_LOCAL_SINK_INVARIANT_TRAINED_VERSION,
  CPP_LOCAL_SINK_MODEL_ID,
  CPP_LOCAL_SINK_ORDER_BALANCED_VERSION,
  CPP_LOCAL_SINK_ORDER_ENCODER_VERSION,
  CPP_LOCAL_SINK_ORDER_TRAINED_VERSION,
  CPP_LOCAL_SINK_SCOPE_REPLAY_VERSION,
  CPP_LOCAL_SINK_TRAINED_VERSION,
  CPP_NAMED_CALL_REFS_ENCODER_VERSION,
  CPP_NAMED_CALL_REFS_FROZEN_VERSION,
  CPP_NAMED_CALL_REFS_MODEL_ID,
  CPP_NAMED_CALL_REFS_TRAINED_VERSION,
  CPP_TWO_HOP_ENCODER_VERSION,
  CPP_TWO_HOP_FROZEN_VERSION,
  CPP_TWO_HOP_MODEL_ID,
  CPP_TWO_HOP_TRAINED_VERSION,
  SWIFT_QUERY_AMBIGUITY_VERSION,
  SWIFT_QUERY_CONTRAST_ENCODER_VERSION,
  SWIFT_QUERY_CONTRAST_TRAINED_VERSION,
  SWIFT_QUERY_ENCODER_VERSION,
  SWIFT_QUERY_MODEL_ID,
  SWIFT_QUERY_TRAINED_VERSION,
  RUST_VALUE_RELATION_COVERAGE_VERSION,
  RUST_VALUE_RELATION_ENCODER_VERSION,
  RUST_VALUE_RELATION_MODEL_ID,
  RUST_VALUE_RELATION_TRAINED_VERSION,
  RUST_VALUE_SINK_ENCODER_VERSION,
  RUST_VALUE_SINK_MODEL_ID,
  RUST_VALUE_SINK_ORDINAL_VERSION, RUST_VALUE_SINK_SCOPE_ENCODER_VERSION, RUST_VALUE_SINK_SCOPE_FROZEN_VERSION,
  RUST_VALUE_SINK_SCOPE_TRAINED_VERSION, RUST_VALUE_SINK_TRAINED_VERSION,
  SYMBOL_SELECTOR_ENCODER_VERSION,
  SYMBOL_SELECTOR_MODEL_ID,
  type UnifiedModelPackage,
  type UnifiedModelPackageResource,
  isTrainedRustValueRelationVersion,
  rustCallRelationFrozenVersion,
  rustValueRelationFrozenVersion,
} from "./unified-model-package.js";
import { namedDeclarationActionSlots, type NamedDeclarationActionKind } from "./tsjs-named-declaration-encoder.js";
import { loadFeatureThresholdsFromFile, loadMissingModeTableFromFile } from "./unified-thresholds.js";
import { requireRustCallFitReceipts } from "./rust-call-fit-receipts.js";
import { requireRustModuleFitReceipts } from "./rust-module-fit-receipts.js";
import { requireRustValueFitReceipts } from "./rust-value-fit-receipts.js";
import { requireRustSinkFitReceipts } from "./rust-sink-fit-receipts.js";
import { requireRustPinnedCallFitReceipts } from "./rust-pinned-call-fit-receipts.js";
import { requireCppDeclarationFitReceipts } from "./cpp-declaration-fit-receipts.js";
import { requireCppDirectCallFitReceipts } from "./cpp-direct-call-fit-receipts.js";
import { requireCppTwoHopFitReceipts } from "./cpp-two-hop-fit-receipts.js";
import { requireCppLocalOriginFitReceipts } from "./cpp-local-origin-fit-receipts.js";
import { requireCppLocalSinkFitReceipts } from "./cpp-local-sink-fit-receipts.js";
import { requireCppNamedReferenceFitReceipts } from "./cpp-named-call-reference-fit-receipts.js";
import { requireSwiftQueryFitReceipts } from "./swift-query-fit-receipts.js";
import { scoreTsJsSymbolGroup } from "../adapters/cli/tsjs-symbol-candidate-evidence.js";
import { requireRustPinnedCallResources } from "../adapters/cli/rust-pinned-call.js";
import { UNIFIED_ENCODER_VERSION } from "./unified-encoder.js";
import {
  addCheckpointIoTiming,
  addPackageReloadSeconds,
  emptyCheckpointIoTiming,
  monotonicSeconds,
  type UnifiedCheckpointIoTiming,
  type UnifiedCumulativeTiming,
  type UnifiedPersistedTiming,
  type UnifiedThisRunTiming,
} from "./unified-timing.js";
import {
  runUnifiedRunnerEvaluate,
  runUnifiedRunnerEvaluateDev,
  type UnifiedRunnerEvaluateDevConfig,
  type UnifiedRunnerEvaluateConfig,
} from "./unified-runner-evaluate.js";
import {
  runUnifiedWarmStartAcceptance,
  type UnifiedWarmStartAcceptanceConfig,
} from "./unified-warmstart-acceptance.js";

const execFileAsync = promisify(execFile);

export type StandardRunnerCommand =
  | "validate-data"
  | "train"
  | "warmstart"
  | "resume"
  | "evaluate"
  | "evaluate-dev"
  | "warmstart-acceptance"
  | "convert-samples";

export type StandardRunnerPhase =
  | "pretraining"
  | "posttraining"
  | "validation"
  | "evaluation"
  | "sample_migration";

export type StandardRunnerStatus =
  | "completed"
  | "paused_or_cancelled"
  | "not_trained"
  | "NO_LEARNED_ROWS"
  | "DATA_INVALID"
  | "failed";

export interface StandardRunnerBudgetConfig {
  readonly budgetSteps: number;
  readonly learningRate: number;
  readonly seed: number;
  readonly checkpointEverySteps?: number;
  readonly updatesThisRun?: number;
}

export interface StandardRunnerConfig {
  readonly schema: "nnanything.l2.standard-runner-config.v1";
  readonly head: L2Head;
  readonly phase: StandardRunnerPhase;
  readonly handwiredRoot: string;
  readonly inputPackagePath: string;
  readonly outputDir: string;
  readonly computeBackend?: L2ComputeBackend;
  readonly sources?: readonly StandardDataSourceDecl[];
  readonly trainSources?: readonly StandardDataSourceDecl[];
  readonly evalSources?: readonly StandardDataSourceDecl[];
  readonly budget?: StandardRunnerBudgetConfig;
  readonly checkpointPath?: string;
  readonly candidatePackagePath?: string;
  readonly eventLogPath?: string;
  readonly convertedJsonlPath?: string;
  readonly filterMultiPartitionJson?: boolean;
}

export interface UnifiedRunnerCorpusConfig {
  readonly root: string;
  readonly admissionsPath: string;
  readonly studentRowsPath: string;
  readonly supervisionRowsPath: string;
  readonly packagePath: string;
  readonly missingModeTablePath: string;
  readonly slotMapPath?: string;
  readonly parentFitConfigPath?: string;
  readonly swiftQueryObservationRowsPath?: string;
  readonly swiftQueryPriorFitConfigPath?: string;
  readonly rustObservationRowsPath?: string;
  readonly rustCallObservationRowsPath?: string;
  readonly rustValueObservationRowsPath?: string;
  readonly rustValueOracleRowsPath?: string;
  readonly rustValuePriorFitConfigPath?: string;
  readonly rustSinkObservationRowsPath?: string;
  readonly rustSinkOracleRowsPath?: string;
  readonly rustSinkDiagnosticPackagePaths?: readonly string[];
  readonly rustSinkOriginPackagePath?: string;
  readonly rustSinkPreviousObservationRowsPath?: string;
  readonly rustPinnedCallObservationRowsPath?: string;
  readonly rustPinnedCallDiagnosticPackagePaths?: readonly string[];
  readonly rustPinnedCallPreviousObservationRowsPath?: string;
  readonly cppDeclarationObservationRowsPath?: string;
  readonly cppDeclarationSourcePlanPath?: string;
  readonly cppDeclarationDiagnosticPackagePaths?: readonly string[];
  readonly cppDirectCallObservationRowsPath?: string;
  readonly cppDirectCallSourcePlanPath?: string;
  readonly cppDirectCallDiagnosticPackagePaths?: readonly string[];
  readonly cppTwoHopSourcePlanPath?: string;
  readonly cppTwoHopObservationRowsPath?: string;
  readonly cppTwoHopDiagnosticPackagePaths?: readonly string[];
  readonly cppLocalOriginSourcePlanPath?: string;
  readonly cppLocalOriginObservationRowsPath?: string;
  readonly cppLocalOriginDiagnosticPackagePaths?: readonly string[];
  readonly cppLocalOriginInterventionPath?: string;
  readonly cppLocalOriginPriorFitConfigPath?: string;
  readonly cppLocalOriginScopeFitConfigPath?: string;
  readonly cppLocalSinkSourcePlanPath?: string;
  readonly cppLocalSinkObservationRowsPath?: string;
  readonly cppLocalSinkDiagnosticPackagePaths?: readonly string[];
  readonly cppNamedReferenceSourcePlanPath?: string;
  readonly cppNamedReferenceObservationRowsPath?: string;
  readonly cppNamedReferenceDiagnosticPackagePaths?: readonly string[];
  readonly rustModuleObservationRowsPath?: string;
  readonly rustModuleOracleRowsPath?: string;
  readonly rustModuleDiagnosticPackagePaths?: readonly string[];
}

export interface UnifiedRunnerTrainingConfig {
  readonly modelId: string;
  readonly version: string;
  readonly optimizer: "full_batch_sgd";
  readonly learningRate: number;
  readonly maxEpochs: number;
  /** Optional bounded invocation for restartable runs; omitted means the full budget. */
  readonly epochsThisRun?: number;
  readonly seed: number;
  readonly init: "xavier_uniform";
  /** Optional explicit resume-only ceiling amendment; only valid with command=resume. */
  readonly ceilingAmendment?: {
    readonly previousMaxEpochs: number;
    readonly amendedMaxEpochs: number;
  };
  /** Optional independent training checkpoint path; defaults beside the package. */
  readonly checkpointPath?: string;
}

export interface UnifiedRunnerWarmStartConfig {
  readonly sourcePackagePath: string;
}

export interface UnifiedRunnerConfig {
  readonly schema: "nnanything.unified.runner-config.v1";
  readonly command: StandardRunnerCommand;
  readonly route: Readonly<{
    readonly domain: string;
    readonly decisionKind: "R" | "D" | "E" | "A";
  }>;
  readonly phase: StandardRunnerPhase;
  readonly encoderVersion: string;
  readonly dataGate: UnifiedDataGateConfig;
  readonly outputDir: string;
  readonly corpus?: UnifiedRunnerCorpusConfig;
  readonly training?: UnifiedRunnerTrainingConfig;
  readonly warmStart?: UnifiedRunnerWarmStartConfig;
  readonly rustDeclarationPositiveGroupIds?: readonly string[];
  readonly rustDeclarationBalanceParentConfigPath?: string;
  readonly rustCallShadowGroupIds?: readonly string[];
  readonly rustCallParentUnknownGroupIds?: readonly string[];
  readonly rustCallFirstFitConfigPath?: string;
  readonly rustModuleTerminalBalance?: {
    readonly baseFitConfigPath: string;
    readonly completeGroupIds: readonly string[];
    readonly deferGroupIds: readonly string[];
  };
  readonly rustSinkOrdinalBalance?: {
    readonly baseFitConfigPath: string;
    readonly weights: readonly { groupRef: string; weight: number }[];
  };
  readonly rustPinnedShapeBalance?: {
    readonly baseFitConfigPath: string;
    readonly weights: readonly { groupRef: string; weight: number }[];
  };
  readonly cppDeclarationReplay?: {
    readonly baseFitConfigPath: string;
    readonly repeatedGroupRefs: readonly string[];
  };
  readonly evaluate?: UnifiedRunnerEvaluateConfig;
  readonly evaluateDev?: UnifiedRunnerEvaluateDevConfig;
  readonly warmstartAcceptance?: UnifiedWarmStartAcceptanceConfig;
}

export interface EvaluationBreakdown {
  readonly totalRows: number;
  readonly overallCorrect: number;
  readonly overallAccuracy: number | null;
  readonly overallDenominator: number;
  readonly fixed: {
    readonly total: number;
    readonly correct: number;
    readonly status: "evaluated" | "not_applicable";
    readonly accuracy: number | null;
    readonly errors: readonly {
      readonly rowId: string;
      readonly gold: string;
      readonly predicted: string;
    }[];
  };
  readonly learned: {
    readonly total: number;
    readonly correct: number;
    readonly status: "evaluated" | "not_applicable";
    readonly accuracy: number | null;
    readonly uniqueProjectionsTotal: number;
    readonly uniqueProjectionsCorrect: number;
    readonly errors: readonly {
      readonly rowId: string;
      readonly gold: string;
      readonly predicted: string;
      readonly logits: readonly number[];
    }[];
  };
  readonly unresolved: {
    readonly total: number;
    readonly status: "unassessable_retained_in_denominator";
    readonly rowIds: readonly string[];
    readonly rows: readonly {
      readonly rowId: string;
      readonly reason: string;
    }[];
  };
  readonly packageImmutableVerified: boolean;
}

export interface StandardHeadRunReport {
  readonly schema: "nnanything.l2.standard-run-report.v1";
  readonly runId: string;
  readonly command: StandardRunnerCommand;
  readonly head: L2Head;
  readonly phase: StandardRunnerPhase;
  readonly status: StandardRunnerStatus;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly wallSeconds: number;
  readonly validationSeconds: number;
  readonly dataValidationSeconds: number;
  readonly packageLoadSeconds: number;
  readonly backendLoadSeconds: number | null;
  readonly loadSeconds: number | null;
  readonly optimizationSeconds: number | null;
  readonly cumulativeOptimizationSeconds: number | null;
  readonly previousOptimizationSeconds: number | null;
  readonly checkpointIOSeconds: number | null;
  readonly evaluationSeconds: number;
  readonly otherProcessOverheadSeconds: number | null;
  readonly timingSemantics: {
    readonly mutuallyExclusivePhases: true;
    readonly wallEquation: "wallSeconds = actual monotonic process wall clock; when all phase measurements are available, otherProcessOverheadSeconds = wallSeconds - (validationSeconds + loadSeconds + optimizationSeconds + checkpointIOSeconds + evaluationSeconds)";
    readonly loadEquation: "loadSeconds = packageLoadSeconds + backendLoadSeconds (deviceLoad + dataPrepare + reload)";
    readonly optimizationNote: "optimizationSeconds is the pure step forward/backward/parameter-update compute time from backend stepMs measurements (strictly excluding package/device load, data preparation, checkpoint I/O, and post-fit evaluation); if backend step timing is unavailable, optimizationSeconds is null and throughput is not computed.";
  };
  readonly stepsThisInvocation: number;
  readonly stepsCumulative: number;
  readonly resumedFromStep: number | null;
  readonly lastPersistedStep: number | null;
  readonly budgetSteps: number;
  readonly processedRows: number;
  readonly learnedRows: number;
  readonly fixedRows: number;
  readonly unresolvedRows: number;
  readonly uniqueOriginalProjections: number;
  readonly uniqueHybridProjections: number;
  readonly uniqueLearnedProjections: number;
  readonly samplesPerSecond: number | null;
  readonly stepsPerSecond: number | null;
  readonly throughputDenominator: string | null;
  readonly stopReason: string;
  readonly error: DataInvalidViolation | { readonly code: string; readonly message: string } | null;
  readonly backend: {
    readonly computeBackend: L2ComputeBackend | "none";
    readonly device: string;
    readonly dtype: "float32";
    readonly threads: 1;
    readonly optimizer: "full_batch_sgd" | "none";
    readonly recipeNote: string;
  };
  readonly paths: {
    readonly inputPackagePath: string;
    readonly outputDir: string;
    readonly checkpointPath: string | null;
    readonly candidatePackagePath: string | null;
    readonly eventLogPath: string | null;
    readonly reportJsonPath: string;
    readonly reportMdPath: string;
  };
  readonly headIsolation: {
    readonly trainedHead: L2Head;
    readonly frozenHeadsUnchanged: boolean | null;
    readonly changedParameterCount: number | null;
  };
  readonly evaluation: EvaluationBreakdown | null;
  readonly dataGateSummary: {
    readonly status: DataGateValidationResult["status"] | "NOT_RUN";
    readonly perSource: DataGateValidationResult["perSource"];
    readonly violations: DataGateValidationResult["violations"];
    readonly coverageLimits: readonly string[];
  };
}

interface CumulativeTimingState {
  readonly cumulativeOptimizationSeconds: number | null;
  readonly cumulativeCheckpointIOSeconds: number;
  readonly cumulativeValidationSeconds: number;
  readonly cumulativeLoadSeconds: number;
  readonly cumulativeWallSeconds: number;
  readonly completedSteps: number;
}

const RECIPE_NOTE =
  "Standard runner delegates optimization to lib/training/l2-mlp-backend.ts + l2-gpu-bridge.py (full_batch_sgd, momentum=0, float32, threads=1). Historical external g3-fit-* scripts used Adam and are HISTORICAL_ONLY; recipes are not interchangeable and no historical Adam reproduction is claimed.";

async function writeAtomicText(targetPath: string, content: string): Promise<string> {
  const resolved = resolve(targetPath);
  await mkdir(dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, "w");
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, resolved);
  return resolved;
}

let unifiedRunIdCounter = 0;

function nextUnifiedRunId(command: StandardRunnerCommand): string {
  unifiedRunIdCounter += 1;
  return `unified-${command}-${Date.now().toString(36)}-${process.pid.toString(36)}-${unifiedRunIdCounter.toString(36)}`;
}

interface UnifiedRunnerReceiptPaths {
  readonly perRunJsonPath: string;
  readonly perRunMdPath: string;
  readonly latestJsonPath: string;
  readonly latestMdPath: string;
}

function unifiedRunnerReceiptPaths(
  outputDir: string,
  runId: string,
): UnifiedRunnerReceiptPaths {
  return {
    perRunJsonPath: join(outputDir, "runs", runId, "run-report.json"),
    perRunMdPath: join(outputDir, "runs", runId, "run-report.md"),
    latestJsonPath: join(outputDir, "run-report.json"),
    latestMdPath: join(outputDir, "run-report.md"),
  };
}

async function writeUnifiedRunnerReceiptFiles(
  outputDir: string,
  runId: string,
  jsonContent: string,
  markdownContent: string,
): Promise<UnifiedRunnerReceiptPaths> {
  const paths = unifiedRunnerReceiptPaths(outputDir, runId);
  await writeAtomicText(paths.perRunJsonPath, jsonContent);
  await writeAtomicText(paths.perRunMdPath, markdownContent);
  await writeAtomicText(paths.latestJsonPath, jsonContent);
  await writeAtomicText(paths.latestMdPath, markdownContent);
  return paths;
}

type UnifiedRunnerOutputStatus =
  | "READY"
  | "NO_LEARNED_ROWS"
  | "DATA_INVALID"
  | "completed"
  | "paused"
  | "failed";

interface UnifiedRunnerCounts {
  readonly studentGroups: number;
  readonly studentRows: number;
  readonly supervisionRows: number;
  readonly labelMissingExcluded: number;
  readonly trainableGroups: number;
  readonly singletonGroupsExcluded?: number;
  readonly optimizationWeight?: number;
  readonly optimizationGroupWeights?: readonly { groupRef: string; weight: number }[];
  readonly learnedRows: number;
}

interface UnifiedCheckpointReloadReceipt {
  readonly checkpointPath: string;
  readonly completedEpochs: number;
  readonly epochRecordCount: number;
  readonly tensorsMatch: boolean;
}

interface UnifiedRunnerReport {
  readonly schema: "nnanything.unified.run-report.v1";
  readonly runId: string;
  readonly command: StandardRunnerCommand;
  readonly route: UnifiedRunnerConfig["route"];
  readonly phase: StandardRunnerPhase;
  readonly encoderVersion: string;
  readonly status: UnifiedRunnerOutputStatus;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly wallSeconds: number;
  /** Finite epoch updates completed by this invocation. null when optimization never ran. */
  readonly optimizerSteps: number | null;
  /** Rows in those finite updates completed by this invocation. null when optimization never ran. */
  readonly processedRows: number | null;
  /** Checkpoint-committed totals carried from the accepted cut point. null when no committed timing exists. */
  readonly committedOptimizerSteps: number | null;
  /** Checkpoint-committed processed rows. null when no committed timing exists. */
  readonly committedProcessedRows: number | null;
  readonly stopReason: string | null;
  readonly thisRun: UnifiedThisRunTiming;
  readonly cumulative: UnifiedCumulativeTiming | null;
  readonly dataGate: UnifiedDataGateResult | null;
  readonly counts: UnifiedRunnerCounts | null;
  readonly trainReport: UnifiedTrainReport | null;
  readonly warmStart?: {
    readonly sourceModelId: string;
    readonly sourceVersion: string;
    readonly sourcePackagePath: string;
    readonly sourcePackageLoadSeconds: number | null;
    readonly epochZero: UnifiedWarmStartEpochZeroReceipt | null;
    readonly initializer: "inherited_package";
    readonly inheritanceSource: "source_package" | "checkpoint";
    readonly sourcePackageLoadedThisRun: boolean;
    readonly sourceTiming: null;
    readonly sourceTimingReason: "package_carries_no_training_timing";
  };
  readonly packageReload: UnifiedPackageReloadReceipt | null;
  readonly checkpointReload: UnifiedCheckpointReloadReceipt | null;
  readonly resumedFromEpoch: number | null;
  readonly error:
    | UnifiedDataGateViolation
    | { readonly code: string; readonly message: string; readonly cause?: string }
    | null;
  readonly candidateState: {
    readonly calibration: "uncalibrated";
    readonly adoption: "not_applied";
  };
  readonly hybridPackageLoaded: false;
  readonly paths: {
    readonly inputPackagePath: null;
    readonly outputDir: string;
    readonly reportJsonPath: string;
    readonly reportMdPath: string;
    readonly studentRowsPath: string;
    readonly supervisionRowsPath: string;
    readonly dataGateRowsPath: string;
    readonly packagePath: string;
    readonly checkpointPath: string;
  };
}

function requireUnifiedCorpus(config: UnifiedRunnerConfig): UnifiedRunnerCorpusConfig {
  if (config.corpus === undefined) {
    throw new UnifiedTrainDataError("unified convert-samples/train requires config.corpus");
  }
  return config.corpus;
}

function requireUnifiedTraining(config: UnifiedRunnerConfig): UnifiedRunnerTrainingConfig {
  if (config.training === undefined) {
    throw new UnifiedTrainDataError("unified train requires config.training");
  }
  return config.training;
}

async function discoverUnifiedFamilyDirs(root: string): Promise<readonly string[]> {
  const resolvedRoot = resolve(root);
  if (existsSync(join(resolvedRoot, "manifest.json"))) return [resolvedRoot];
  const entries = await readdir(resolvedRoot, { withFileTypes: true });
  const dirs: string[] = [];
  for (const entry of entries) {
    const candidate = join(resolvedRoot, entry.name);
    const isDirectory = entry.isDirectory()
      || (entry.isSymbolicLink() && (await stat(candidate)).isDirectory());
    if (isDirectory && existsSync(join(candidate, "manifest.json"))) {
      dirs.push(candidate);
    }
  }
  dirs.sort();
  if (dirs.length === 0) {
    throw new UnifiedTrainDataError(`no source family with manifest.json under ${resolvedRoot}`);
  }
  return dirs;
}

interface UnifiedFamilyAdmission {
  readonly partition: string;
  readonly usableForTrainingSupervision: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function loadUnifiedFamilyAdmissions(
  admissionsPath: string,
): Promise<ReadonlyMap<string, UnifiedFamilyAdmission>> {
  const resolvedPath = resolve(admissionsPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(resolvedPath, "utf8")) as unknown;
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    throw new UnifiedTrainDataError(`cannot load corpus admissions ${resolvedPath}: ${message}`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.familyAdmissions)) {
    throw new UnifiedTrainDataError(`corpus admissions ${resolvedPath} must declare familyAdmissions[]`);
  }
  const admissions = new Map<string, UnifiedFamilyAdmission>();
  for (const entry of parsed.familyAdmissions) {
    if (
      !isRecord(entry)
      || typeof entry.sourceGroup !== "string"
      || typeof entry.partition !== "string"
      || typeof entry.usableForTrainingSupervision !== "boolean"
    ) {
      throw new UnifiedTrainDataError(`corpus admissions ${resolvedPath} contains a malformed family admission`);
    }
    admissions.set(entry.sourceGroup, {
      partition: entry.partition,
      usableForTrainingSupervision: entry.usableForTrainingSupervision,
    });
  }
  return admissions;
}

async function loadUnifiedFamilyManifestSource(familyDir: string): Promise<{
  readonly sourceGroup: string;
  readonly partition: string;
}> {
  const manifestPath = join(familyDir, "manifest.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8")) as unknown;
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    throw new UnifiedTrainDataError(`cannot load source family manifest ${manifestPath}: ${message}`);
  }
  if (
    !isRecord(parsed)
    || typeof parsed.sourceGroup !== "string"
    || typeof parsed.partition !== "string"
  ) {
    throw new UnifiedTrainDataError(`source family manifest ${manifestPath} must declare sourceGroup and partition`);
  }
  return { sourceGroup: parsed.sourceGroup, partition: parsed.partition };
}

function requireAdmittedTrainingSource(
  admissions: ReadonlyMap<string, UnifiedFamilyAdmission>,
  sourceGroup: string,
): void {
  const admission = admissions.get(sourceGroup);
  if (admission === undefined) {
    throw new UnifiedTrainDataError(`source ${sourceGroup} is not declared in corpus admissions`);
  }
  if (admission.usableForTrainingSupervision !== true) {
    throw new UnifiedTrainDataError(
      `source ${sourceGroup} is not usable for training supervision in corpus admissions`,
    );
  }
}

function requireAdmittedSourcePartition(
  admissions: ReadonlyMap<string, UnifiedFamilyAdmission>,
  sourceGroup: string,
  partition: string,
): void {
  const admission = admissions.get(sourceGroup);
  if (admission === undefined) {
    throw new UnifiedTrainDataError(`source ${sourceGroup} is not declared in corpus admissions`);
  }
  if (admission.partition.toLowerCase() !== partition.toLowerCase()) {
    throw new UnifiedTrainDataError(
      `source ${sourceGroup} partition ${partition} does not match admitted partition ${admission.partition}`,
    );
  }
}

function studentRowsForRunner(groups: readonly StudentGroup[]): readonly Record<string, unknown>[] {
  return groups.flatMap(group =>
    group.candidates.map(candidate => ({
      schema: UNIFIED_STUDENT_ROW_SCHEMA,
      group_id: group.group_id,
      sampleId: group.sampleId,
      requestRef: group.requestRef,
      stepId: group.stepId,
      targetRef: group.targetRef,
      pendingRelationRef: group.pendingRelationRef,
      sourceGroup: group.sourceGroup,
      language: group.language,
      adapterRef: group.adapterRef,
      derivationFamily: group.derivationFamily,
      semanticStratum: group.semanticStratum,
      stepContextRef: group.stepContextRef,
      candidateGroupRef: group.candidateGroupRef,
      featureSchemaVersion: group.featureSchemaVersion,
      encoderVersion: group.encoderVersion,
      partition: group.partition,
      candidateEnumeration: group.candidateEnumeration,
      coverageCursorRef: group.coverageCursorRef,
      evidenceRefs: group.evidenceRefs,
      failureMode: group.failureMode,
      candidateRef: candidate.candidateRef,
      optionSemantics: candidate.optionSemantics,
      candidateKind: candidate.candidateKind,
      x: candidate.input,
      missingMode: candidate.missingMode,
    })),
  );
}

function dataGateRowsForRunner(
  groups: readonly StudentGroup[],
  supervisionRows: readonly SupervisionRow[],
  route: UnifiedRunnerConfig["route"],
): readonly UnifiedDataGateRow[] {
  const supervisionByGroup = new Map<string, SupervisionRow>();
  for (const row of supervisionRows) {
    if (supervisionByGroup.has(row.group_id)) {
      throw new UnifiedTrainDataError(`duplicate supervision group ${row.group_id}`);
    }
    supervisionByGroup.set(row.group_id, row);
  }
  return groups.map(group => {
    const supervision = supervisionByGroup.get(group.group_id);
    if (supervision === undefined) {
      throw new UnifiedTrainDataError(`missing supervision for ${group.group_id}`);
    }
    const first = group.candidates[0];
    if (first === undefined) {
      throw new UnifiedTrainDataError(`candidate set S_g is empty for ${group.group_id}`);
    }
    if (group.partition === "VERIFICATION") {
      throw new UnifiedTrainDataError(`data gate does not accept VERIFICATION group ${group.group_id}`);
    }
    const candidates = group.candidates.map(candidate => candidate.candidateRef);
    const allowed = supervision.labelMissing
      ? candidates
      : supervision.goldAllowedCandidateRefs;
    return {
      schema: UNIFIED_DATA_ROW_SCHEMA,
      rowId: group.group_id,
      sourceGroup: group.sourceGroup,
      partition: group.partition,
      route,
      input: first.input,
      candidateInputs: group.candidates.map(candidate => ({
        candidateRef: candidate.candidateRef,
        input: candidate.input,
      })),
      missingMode: first.missingMode,
      candidates,
      allowed,
      gold: supervision.labelMissing ? "unknown" : (allowed[0] ?? "unknown"),
      labelMissing: supervision.labelMissing,
      enumeration: group.candidateEnumeration,
    };
  });
}

function isNamedReexportAction(candidate: StudentGroup["candidates"][number], first: readonly number[]): boolean {
  const { input, optionSemantics } = candidate;
  if (input.slice(0, 25).some(value => value !== 0) || input.slice(37).some(value => value !== 0)
    || [32, 35].some(slot => (input[slot] !== 0 && input[slot] !== 1) || input[slot] !== first[slot])) return false;
  if (optionSemantics === "insufficient_evidence") {
    return input[26] === 1 && [25, 27, 28, 29, 30, 31, 33, 34, 36].every(slot => input[slot] === 0);
  }
  return optionSemantics === "verify_alias_binding" && input[25] === 1 && input[26] === 0
    && (input[27] === 0.5 || input[27] === 1)
    && [28, 30].every(slot => input[slot] === -1 || input[slot] === 0 || input[slot] === 1)
    && [29, 31, 33, 34, 36].every(slot => input[slot] === 0 || input[slot] === 1)
    && (input[27] === 1 || [29, 30, 34].every(slot => input[slot] === 0));
}

function isPythonBindingAction(candidate: StudentGroup["candidates"][number], first: readonly number[], contextual: boolean): boolean {
  const { input, optionSemantics, missingMode } = candidate;
  const abstains = optionSemantics === "insufficient_evidence";
  const booleans = input.slice(40, 54).filter((_, index) => index !== 12);
  if ((!abstains && optionSemantics !== "verify_binding") || input[0] !== 0
    || input[1] !== Number(!abstains) || input[2] !== Number(abstains)
    || input.slice(3, 40).some(value => value !== 0) || input.slice(contextual ? 56 : 54).some(value => value !== 0)
    || booleans.some(value => value !== 0 && value !== 1)
    || input[50] !== 1 || [48, 49, 50, 51].some(slot => input[slot] !== first[slot])) return false;
  if (contextual && ([54, 55].some(slot => (input[slot] !== 0 && input[slot] !== 1) || input[slot] !== first[slot])
    || (input[54] === 1 && input[49] !== 1))) return false;
  if (abstains) {
    return input.slice(40, 48).every(value => value === 0) && input[52] === 0 && input[53] === 0 && missingMode.length === 0;
  }
  if (input[40]! + input[41]! !== 1 || [43, 44, 45, 46].reduce((sum, slot) => sum + input[slot]!, 0) > 1) return false;
  if (input[43] === 0) return input[52] === 0 && input[53] === 0 && missingMode.length === 0;
  if (input[52] === 1) return missingMode.length === 0;
  return input[52] === -1 && missingMode.length === 1 && missingMode[0]?.slotIndex === 52
    && missingMode[0].fieldRef === "importSource";
}

function isPythonAliasAction(candidate: StudentGroup["candidates"][number], first: readonly number[]): boolean {
  const { input, optionSemantics, missingMode } = candidate;
  const stage = input[23];
  const read = optionSemantics === "read_module";
  const check = optionSemantics === "verify_target";
  const abstain = optionSemantics === "insufficient_evidence";
  const proposalSlots = [40, 41, 42, 43, 44, 46];
  const occupied = new Set([16, 17, 19, 20, 22, 23, 45, ...proposalSlots]);
  if ((!read && !check && !abstain) || (stage !== 0 && stage !== 1)
    || input[16] !== Number(read) || input[17] !== Number(check) || input[19] !== Number(abstain)
    || input[20] !== 1 - stage || input[22] !== 1 || [20, 22, 23, 45].some(slot => input[slot] !== first[slot])
    || input.some((value, index) => !occupied.has(index) && value !== 0) || missingMode.length !== 0
    || (input[45] !== 0 && input[45] !== 1) || (stage === 0 && input[45] !== 0)
    || (read && stage !== 0) || (check && stage !== 1)) return false;
  if (!check) return proposalSlots.every(slot => input[slot] === 0);
  return proposalSlots.every(slot => input[slot] === 0 || input[slot] === 1) && input[41]! + input[42]! === 1;
}

function isPythonAnalysisAction(candidate: StudentGroup["candidates"][number], first: readonly number[], call: boolean): boolean {
  const { input, optionSemantics, missingMode } = candidate;
  const stop = optionSemantics === "insufficient_evidence";
  const sink = !call && first[24] === 1;
  const proceed = call ? "inspect_call" : sink ? "verify_read" : "verify_write";
  if (!stop && optionSemantics !== proceed) return false;
  const shared = call ? [20, 21, 22, 23, 24, 56] : [20, 21, 22, 23, 24];
  const facts = !call && !stop ? [40, 41, 42, 43, 44, 45] : [];
  const chosen = stop ? 19 : sink ? 17 : 16;
  const populated = new Set([chosen, ...shared, ...facts]);
  if (input[chosen] !== 1 || input.some((value, slot) => (value !== 0 && value !== 1)
    || (value !== 0 && !populated.has(slot))) || missingMode.length !== 0
    || shared.some(slot => input[slot] !== first[slot]) || input[20] !== 1 || input[21] !== 0) return false;
  if (call) return input[23] === 1 && input[24] === 0 && input[56] === 1;
  return input[22] === 1 && (sink || input[23] === 0) && (stop
    || (input[40] === 1 && input[41] === 1 && input[42]! + input[43]! === 1 && input[45] === 1));
}

async function requireParentReplay(
  config: UnifiedRunnerConfig,
  student: readonly StudentGroup[],
  supervision: readonly SupervisionRow[],
  admissions: ReadonlyMap<string, UnifiedFamilyAdmission>,
) {
  const rust = config.encoderVersion === RUST_DECLARATION_ENCODER_VERSION;
  const rustInnerDoc = config.encoderVersion === RUST_DECLARATION_INNER_DOC_ENCODER_VERSION;
  const rustDoc = rustInnerDoc || config.encoderVersion === RUST_DECLARATION_DOC_ENCODER_VERSION;
  const rustMacro = rustDoc && config.training?.version === RUST_DECLARATION_MACRO_REPLAY_VERSION;
  const cppTwoHop = config.encoderVersion === CPP_TWO_HOP_ENCODER_VERSION;
  const cppNamed = config.encoderVersion === CPP_NAMED_CALL_REFS_ENCODER_VERSION;
  const cppReplay = cppTwoHop || cppNamed;
  const callFrozen = rustCallRelationFrozenVersion(config.encoderVersion);
  const valueFrozen = rustValueRelationFrozenVersion(config.encoderVersion);
  const rustValue = valueFrozen !== undefined;
  const rustModule = config.encoderVersion === RUST_MODULE_LAYOUT_ENCODER_VERSION;
  const inheritsRustDeclaration = rustDoc || callFrozen !== undefined || rustValue || rustModule;
  const scope = cppTwoHop ? "C++ two hop" : cppNamed ? "C++ named reference" : rust || rustDoc ? "Rust declaration" : callFrozen ? "Rust call relation"
    : rustValue ? "Rust value" : rustModule ? "Rust module" : "Python symbol";
  const path = requireUnifiedCorpus(config).parentFitConfigPath;
  if (!path) throw new UnifiedTrainDataError(`${scope} training requires the approved parent fit config`);
  const parent = JSON.parse(await readFile(resolve(path), "utf8")) as UnifiedRunnerConfig;
  const analysis = pythonAnalysisModel(config.encoderVersion);
  const expected = cppReplay
    ? { domain: "cpp", encoder: CPP_DIRECT_CALL_ENCODER_VERSION, id: CPP_DIRECT_CALL_MODEL_ID, version: CPP_DIRECT_CALL_TRAINED_VERSION }
    : rust
    ? { domain: "tsjs", encoder: UNIFIED_ENCODER_VERSION, id: "nn-code.tsjs.symbols.r", version: "0.1.4-tsjs-unknown-warmstart-r1" }
    : rustMacro || rustInnerDoc
    ? { domain: "rust", encoder: RUST_DECLARATION_DOC_ENCODER_VERSION, id: RUST_DECLARATION_MODEL_ID,
      version: rustInnerDoc ? RUST_DECLARATION_MACRO_REPLAY_VERSION : RUST_DECLARATION_DOC_TRAINED_VERSION }
    : inheritsRustDeclaration
    ? { domain: "rust", encoder: RUST_DECLARATION_ENCODER_VERSION, id: RUST_DECLARATION_MODEL_ID,
      version: RUST_DECLARATION_HEADER_CONTRAST_VERSION }
    : config.encoderVersion === PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION || analysis !== undefined
    ? { domain: "python", encoder: PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION, id: PYTHON_SYMBOL_CONTEXT_MODEL_ID,
      version: PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION }
    : { domain: "tsjs", encoder: NAMED_DECLARATION_ENCODER_VERSION, id: NAMED_DECLARATION_MODEL_ID,
      version: "0.2.0-named-declaration-candidate" };
  if (parent.schema !== "nnanything.unified.runner-config.v1" || parent.route?.domain !== expected.domain
    || parent.route.decisionKind !== "R" || parent.encoderVersion !== expected.encoder
    || parent.training?.modelId !== expected.id || parent.training.version !== expected.version) {
    throw new UnifiedTrainDataError(`${scope} training requires the approved parent fit identity`);
  }
  const parentCorpus = requireUnifiedCorpus(parent);
  const [parentStudent, parentSupervision, parentAdmissions, parentReport] = await Promise.all([
    loadStudentRowsFile(resolve(parentCorpus.studentRowsPath), { checkGroupMetadata: true }),
    loadSupervisionRowsFile(resolve(parentCorpus.supervisionRowsPath)),
    loadUnifiedFamilyAdmissions(parentCorpus.admissionsPath),
    readFile(resolve(parent.outputDir, "run-report.json"), "utf8").then(text => JSON.parse(text) as UnifiedRunnerReport),
  ]);
  if (parentReport.status !== "completed" || parentReport.counts?.studentGroups !== parentStudent.length
    || parentReport.counts.supervisionRows !== parentSupervision.length) {
    throw new UnifiedTrainDataError(`${scope} parent replay differs from the completed parent fit`);
  }
  const expectedInitializer = rust ? { id: RUST_DECLARATION_MODEL_ID, initial: RUST_DECLARATION_FROZEN_VERSION }
    : rustInnerDoc ? { id: RUST_DECLARATION_MODEL_ID, initial: RUST_DECLARATION_INNER_DOC_FROZEN_VERSION }
    : rustMacro ? { id: RUST_DECLARATION_MODEL_ID, initial: RUST_DECLARATION_DOC_TRAINED_VERSION }
    : rustDoc ? { id: RUST_DECLARATION_MODEL_ID, initial: RUST_DECLARATION_DOC_FROZEN_VERSION }
    : callFrozen ? { id: RUST_CALL_RELATION_MODEL_ID, initial: callFrozen }
    : valueFrozen ? { id: RUST_VALUE_RELATION_MODEL_ID, initial: valueFrozen }
    : rustModule ? { id: RUST_MODULE_LAYOUT_MODEL_ID, initial: RUST_MODULE_LAYOUT_FROZEN_VERSION }
    : cppTwoHop ? { id: CPP_TWO_HOP_MODEL_ID, initial: CPP_TWO_HOP_FROZEN_VERSION }
    : cppNamed ? { id: CPP_NAMED_CALL_REFS_MODEL_ID, initial: CPP_NAMED_CALL_REFS_FROZEN_VERSION } : analysis;
  let initializerTensors: UnifiedModelPackage["tensors"] | undefined;
  let inheritedWeights: UnifiedRunnerConfig["rustDeclarationPositiveGroupIds"];
  if (expectedInitializer) {
    if (!config.warmStart?.sourcePackagePath) throw new UnifiedTrainDataError(`${scope} training requires the frozen initializer`);
    const [original, initializer] = await Promise.all([
      loadUnifiedModelPackageFromFile(resolve(parentCorpus.packagePath)),
      loadUnifiedModelPackageFromFile(resolve(config.warmStart.sourcePackagePath)),
    ]).catch((error: unknown) => {
      throw new UnifiedTrainDataError(error instanceof Error ? error.message : `${scope} initializer is unavailable`);
    });
    if (original.package.modelId !== expected.id || original.package.version !== expected.version
      || original.package.encoderVersion !== expected.encoder || initializer.package.modelId !== expectedInitializer.id
      || initializer.package.version !== expectedInitializer.initial || !isDeepStrictEqual(initializer.package.tensors, original.package.tensors)) {
      throw new UnifiedTrainDataError(`${scope} initializer must preserve the completed parent's tensors`);
    }
    if (rust && (initializer.package.encoderVersion !== RUST_DECLARATION_ENCODER_VERSION
      || resolve(parentReport.paths.packagePath ?? "") !== resolve(parentCorpus.packagePath)
      || parentStudent.length !== 20 || parentReport.counts?.studentRows !== 87 || parentAdmissions.size !== 5)) {
      throw new UnifiedTrainDataError("Rust declaration requires the complete qualified parent fit and matching frozen encoder");
    }
    if (inheritsRustDeclaration) {
      let inheritedRecipe = parent;
      if (rustMacro || rustInnerDoc) {
        async function predecessor(recipe: UnifiedRunnerConfig) {
          const path = requireUnifiedCorpus(recipe).parentFitConfigPath;
          if (!path) throw new UnifiedTrainDataError("Rust declaration replay needs the original weighted lineage");
          return JSON.parse(await readFile(resolve(path), "utf8")) as UnifiedRunnerConfig;
        }
        inheritedRecipe = await predecessor(parent);
        if (rustInnerDoc) {
          if (inheritedRecipe.encoderVersion !== RUST_DECLARATION_DOC_ENCODER_VERSION
            || inheritedRecipe.training?.modelId !== RUST_DECLARATION_MODEL_ID
            || inheritedRecipe.training.version !== RUST_DECLARATION_DOC_TRAINED_VERSION) {
            throw new UnifiedTrainDataError("Rust inner documentation replay requires the original documentation fit lineage");
          }
          inheritedRecipe = await predecessor(inheritedRecipe);
        }
        if (inheritedRecipe.encoderVersion !== RUST_DECLARATION_ENCODER_VERSION
          || inheritedRecipe.training?.modelId !== RUST_DECLARATION_MODEL_ID
          || inheritedRecipe.training.version !== RUST_DECLARATION_HEADER_CONTRAST_VERSION
          || parentReport.committedOptimizerSteps !== parent.training.maxEpochs) {
          throw new UnifiedTrainDataError("Rust macro replay requires the completed declaration v2 fit and its v1 lineage");
        }
      }
      const priorFit = inheritedRecipe.rustDeclarationBalanceParentConfigPath;
      if (!priorFit) throw new UnifiedTrainDataError(`${scope} requires the original weighted parent recipe`);
      const weighted = JSON.parse(await readFile(resolve(priorFit), "utf8")) as UnifiedRunnerConfig;
      const expectedCounts = rustInnerDoc ? { groups: 90, rows: 237, sources: 21, weight: 80 }
        : rustMacro ? { groups: 78, rows: 211, sources: 19, weight: 70 }
        : { groups: 60, rows: 172, sources: 16, weight: 55 };
      inheritedWeights = inheritedRecipe.rustDeclarationPositiveGroupIds;
      if (initializer.package.encoderVersion !== config.encoderVersion
        || resolve(parentReport.paths.packagePath ?? "") !== resolve(parentCorpus.packagePath)
        || resolve(parentReport.paths.studentRowsPath ?? "") !== resolve(parentCorpus.studentRowsPath)
        || resolve(parentReport.paths.supervisionRowsPath ?? "") !== resolve(parentCorpus.supervisionRowsPath)
        || parentStudent.length !== expectedCounts.groups || parentReport.counts?.studentRows !== expectedCounts.rows
        || parentAdmissions.size !== expectedCounts.sources || parentReport.counts.optimizationWeight !== expectedCounts.weight
        || weighted.training?.version !== RUST_DECLARATION_BALANCED_VERSION
        || !Array.isArray(inheritedWeights) || inheritedWeights.length !== 2 || new Set(inheritedWeights).size !== 2
        || !isDeepStrictEqual([...inheritedWeights].sort(), [...weighted.rustDeclarationPositiveGroupIds ?? []].sort())) {
        throw new UnifiedTrainDataError(`${scope} requires the complete approved parent fit and original weights`);
      }
    }
    if (rustDoc) {
      const [oldThresholds, newThresholds, oldMissing, newMissing, fitMissing] = await Promise.all([
        loadFeatureThresholdsFromFile(original.resolvedResources.thresholdsPath, expected.encoder),
        loadFeatureThresholdsFromFile(initializer.resolvedResources.thresholdsPath, config.encoderVersion),
        loadMissingModeTableFromFile(original.resolvedResources.missingModeTablePath),
        loadMissingModeTableFromFile(initializer.resolvedResources.missingModeTablePath),
        loadMissingModeTableFromFile(resolve(requireUnifiedCorpus(config).missingModeTablePath)),
      ]);
      if (!isDeepStrictEqual(newThresholds, { ...oldThresholds, encoderVersion: config.encoderVersion })
        || !isDeepStrictEqual(oldMissing, newMissing) || !isDeepStrictEqual(newMissing, fitMissing)
        || resolve(config.dataGate.thresholdsPath) !== initializer.resolvedResources.thresholdsPath
        || !isDeepStrictEqual(config.training, { ...parent.training,
          version: rustInnerDoc ? config.training?.version
            : rustMacro ? RUST_DECLARATION_MACRO_REPLAY_VERSION : RUST_DECLARATION_DOC_TRAINED_VERSION })) {
        throw new UnifiedTrainDataError("Rust declaration doc training requires the parent resources and fixed optimization recipe");
      }
    }
    if (cppReplay) {
      const [oldThresholds, newThresholds, oldMissing, newMissing, fitMissing] = await Promise.all([
        loadFeatureThresholdsFromFile(original.resolvedResources.thresholdsPath, CPP_DIRECT_CALL_ENCODER_VERSION),
        loadFeatureThresholdsFromFile(initializer.resolvedResources.thresholdsPath, config.encoderVersion),
        loadMissingModeTableFromFile(original.resolvedResources.missingModeTablePath),
        loadMissingModeTableFromFile(initializer.resolvedResources.missingModeTablePath),
        loadMissingModeTableFromFile(resolve(requireUnifiedCorpus(config).missingModeTablePath)),
      ]);
      const expectedMissing = cppNamed ? { ...oldMissing, entries: [...oldMissing.entries,
        { slotIndex: 51, block: "G6", caseRef: "cpp.references.pendingPhysicalPosition", fill: -1, reason: "not_requested" }] } : oldMissing;
      if (initializer.package.encoderVersion !== config.encoderVersion
        || !isDeepStrictEqual(newThresholds, { ...oldThresholds, encoderVersion: config.encoderVersion })
        || !isDeepStrictEqual(expectedMissing, newMissing) || !isDeepStrictEqual(newMissing, fitMissing)
        || resolve(config.dataGate.thresholdsPath) !== initializer.resolvedResources.thresholdsPath
        || resolve(parentReport.paths.packagePath ?? "") !== resolve(parentCorpus.packagePath)
        || resolve(parentReport.paths.studentRowsPath ?? "") !== resolve(parentCorpus.studentRowsPath)
        || resolve(parentReport.paths.supervisionRowsPath ?? "") !== resolve(parentCorpus.supervisionRowsPath)
        || parentStudent.length !== 49 || parentReport.counts?.studentRows !== 124 || parentAdmissions.size !== 13
        || parentReport.counts.optimizationGroupWeights?.length !== 49) {
        throw new UnifiedTrainDataError(`${scope} requires its qualified one-hop model resources and full replay`);
      }
    }
    initializerTensors = initializer.package.tensors;
  }
  const actualStudent = new Map(student.map(group => [group.group_id, group]));
  const actualSupervision = new Map(supervision.map(row => [row.group_id, row]));
  for (const group of parentStudent) {
    if (!isDeepStrictEqual(actualStudent.get(group.group_id), { ...group, encoderVersion: config.encoderVersion })) {
      throw new UnifiedTrainDataError(`${scope} parent student replay missing or altered: ${group.group_id}`);
    }
  }
  for (const row of parentSupervision) {
    if (!isDeepStrictEqual(actualSupervision.get(row.group_id), row)) {
      throw new UnifiedTrainDataError(`${scope} parent supervision missing or altered: ${row.group_id}`);
    }
  }
  for (const [source, admission] of parentAdmissions) {
    if (!isDeepStrictEqual(admissions.get(source), admission)) {
      throw new UnifiedTrainDataError(`${scope} parent source admission missing or altered: ${source}`);
    }
  }
  return { parentGroups: new Set(parentStudent.map(group => group.group_id)),
    inheritedWeights, initializerTensors,
    cppParentWeights: cppReplay ? parentReport.counts?.optimizationGroupWeights : undefined };
}

async function requirePriorRustValueFit(config: UnifiedRunnerConfig, student: readonly StudentGroup[],
  labels: ReadonlyMap<string, SupervisionRow>, admissions: ReadonlyMap<string, UnifiedFamilyAdmission>) {
  const path = requireUnifiedCorpus(config).rustValuePriorFitConfigPath;
  if (!path) throw new UnifiedTrainDataError("Rust value coverage fit needs the retained .20 replay");
  const prior = JSON.parse(await readFile(resolve(path), "utf8")) as UnifiedRunnerConfig;
  const corpus = requireUnifiedCorpus(prior);
  const [priorStudent, priorGold, priorAdmissions, report] = await Promise.all([
    loadStudentRowsFile(resolve(corpus.studentRowsPath), { checkGroupMetadata: true }),
    loadSupervisionRowsFile(resolve(corpus.supervisionRowsPath)),
    loadUnifiedFamilyAdmissions(corpus.admissionsPath),
    readFile(resolve(prior.outputDir, "run-report.json"), "utf8").then(raw => JSON.parse(raw) as UnifiedRunnerReport),
  ]);
  const retained = new Map(student.map(group => [group.group_id, group]));
  if (prior.command !== "warmstart" || prior.training?.version !== RUST_VALUE_RELATION_TRAINED_VERSION
    || prior.encoderVersion !== config.encoderVersion || prior.phase !== config.phase
    || config.dataGate.thresholdsPath !== prior.dataGate.thresholdsPath
    || !isDeepStrictEqual(prior.training, { ...config.training, version: prior.training.version })
    || !isDeepStrictEqual(config.warmStart, prior.warmStart)
    || report.status !== "completed" || report.optimizerSteps !== prior.training.maxEpochs
    || priorStudent.length !== 96 || priorGold.length !== 96 || report.counts?.optimizationWeight !== 79
    || report.paths.studentRowsPath !== corpus.studentRowsPath || report.paths.supervisionRowsPath !== corpus.supervisionRowsPath
    || !priorStudent.every(group => isDeepStrictEqual(group, retained.get(group.group_id)))
    || !priorGold.every(row => isDeepStrictEqual(row, labels.get(row.group_id)))
    || ![...priorAdmissions].every(([source, admission]) => isDeepStrictEqual(admission, admissions.get(source)))) {
    throw new UnifiedTrainDataError("Rust value coverage fit altered the prior replay, initializer or recipe");
  }
}

function requireConsistentRankings(student: readonly StudentGroup[], labels: ReadonlyMap<string, SupervisionRow>, scope: string) {
  const edges = new Map<string, Map<string, string>>();
  const incoming = new Map<string, number>();
  for (const group of student) {
    const allowed = labels.get(group.group_id)?.goldAllowedCandidateRefs;
    if (allowed?.length !== 1) continue;
    const winner = group.candidates.find(candidate => candidate.candidateRef === allowed[0]);
    if (!winner) continue;
    const upper = JSON.stringify(winner.input);
    const lower = edges.get(upper) ?? new Map<string, string>();
    edges.set(upper, lower);
    if (!incoming.has(upper)) incoming.set(upper, 0);
    for (const candidate of group.candidates) {
      if (candidate === winner) continue;
      const key = JSON.stringify(candidate.input);
      if (lower.has(key)) continue;
      lower.set(key, group.group_id);
      incoming.set(key, (incoming.get(key) ?? 0) + 1);
    }
  }
  const ordered = [...incoming].filter(([, count]) => count === 0).map(([input]) => input);
  for (const input of ordered) {
    for (const lower of edges.get(input)?.keys() ?? []) {
      const count = incoming.get(lower)! - 1;
      incoming.set(lower, count);
      if (count === 0) ordered.push(lower);
    }
  }
  if (ordered.length !== incoming.size) {
    const implicated = new Set<string>();
    for (const [upper, lower] of edges) {
      if (!incoming.get(upper)) continue;
      for (const [target, group] of lower) if (incoming.get(target)) implicated.add(group);
    }
    throw new UnifiedTrainDataError(`${scope} pairwise rankings contain a cycle: ${[...implicated].join(", ")}`);
  }
}

function validateRustDeclarationGroup(group: StudentGroup, label: SupervisionRow, rustDoc: boolean, rustInnerDoc: boolean): void {
  const fail = () => { throw new UnifiedTrainDataError(`invalid Rust declaration group ${group.group_id}`); };
  if (group.partition !== "TRAIN" || label.partition !== "TRAIN" || label.labelMissing
    || group.language !== "rust" || !("requestRef" in label) || !("stepId" in label)
    || group.requestRef !== label.requestRef || group.stepId !== label.stepId
    || !group.stepId.startsWith(`${group.requestRef}:step:`) || !group.requestRef) fail();
  const allowed = label.goldAllowedCandidateRefs[0];
  const gold = group.candidates.find(candidate => candidate.candidateRef === allowed);
  const first = group.candidates[0];
  if (!gold || !first || label.goldAllowedCandidateRefs.length !== 1) return fail();
  const receipt = group.evidenceRefs[0];
  const options = group.candidates.map(candidate => candidate.optionSemantics).sort().join("|");
  const read = options === "RETURN|observe";
  const relation = options === "judge=false|judge=true|judge=unknown";
  const terminal = options === "DEFER" || options === "DEFER|RETURN";
  if ((read ? group.evidenceRefs.length !== 0 || gold.optionSemantics !== "observe"
    : !receipt || group.evidenceRefs.length !== 1)
    || (!read && !relation && !terminal)
    || (terminal && gold.optionSemantics !== (options === "DEFER" ? "DEFER" : "RETURN"))) fail();
  const actionBits = read ? [49, 52, 53] : relation ? [36, 37, 38] : [49];
  for (const item of group.candidates) {
    const { candidateRef, optionSemantics, candidateKind, input, missingMode } = item;
    const expectKind = relation ? "relation" : optionSemantics === "observe" ? "action" : "control";
    if (candidateRef !== `${group.stepId}:${optionSemantics}` || candidateKind !== expectKind
      || input.some((value, slot) => !actionBits.includes(slot) && value !== first.input[slot])
      || !isDeepStrictEqual(missingMode, first.missingMode) || input[56] !== 1 || input[60] !== 0
      || [11, 16, 17, 18, 43].some(slot => input[slot] !== Number(!read))
      || input[36] !== Number(optionSemantics === "judge=true") || input[37] !== Number(optionSemantics === "judge=false")
      || input[38] !== Number(optionSemantics === "judge=unknown") || input[49] !== Number(optionSemantics === "RETURN")
      || input[52] !== Number(expectKind === "control") || input[53] !== Number(expectKind === "action")
      || (relation && (input[44] !== 1 || input[61] !== 1 || input[62] !== -1))
      || (terminal && options === "DEFER|RETURN" && ([31, 42, 55].some(slot => input[slot] !== 0)
        || (input[15] !== 0 && !(rustInnerDoc && input[15] === 0.5))
        || (input[14] !== 0 && !(rustDoc && input[14] === 0.5))))) fail();
  }
}

async function requireRustObservationChains(student: readonly StudentGroup[], parentGroups: ReadonlySet<string>, observationPath?: string) {
  const requests = new Map<string, StudentGroup[]>();
  for (const group of student) {
    if (parentGroups.has(group.group_id)) continue;
    const request = requests.get(group.requestRef) ?? [];
    request.push(group);
    requests.set(group.requestRef, request);
  }
  for (const [ref, groups] of requests) {
    const first = groups[0];
    const last = groups.at(-1);
    const receipt = last?.evidenceRefs[0];
    if (!first || !last || groups.length < 2 || !receipt || first.evidenceRefs.length !== 0
      || !last.candidates.every(candidate => candidate.candidateKind === "control")
      || groups.some((group, index) => group.stepId !== `${ref}:step:${index}`
        || group.sourceGroup !== first.sourceGroup || group.sampleId !== first.sampleId
        || (index > 0 && group.evidenceRefs[0] !== receipt))
      || groups.slice(1, -1).some(group => !group.candidates.every(candidate => candidate.candidateKind === "relation"))) {
      throw new UnifiedTrainDataError(`Rust declaration training steps do not share an actual read sequence: ${ref}`);
    }
  }
  if (requests.size === 0) throw new UnifiedTrainDataError("Rust declaration training requires new observed requests");
  if (!observationPath) throw new UnifiedTrainDataError("Rust declaration training requires the captured CLI observations");
  type CapturedRequest = {
    family: { sourceGroup: string };
    nnCode: { stdout: { trace: { requestRef: string; observation: { status: string; trace: { sourceReceipt: string } } };
      modelSelections: { context: { stepId: string; action: { receiptRef: string | null };
        candidateGroup: { candidateGroupRef: string; candidates: Pick<StudentGroup["candidates"][number],
          "candidateRef" | "optionSemantics" | "candidateKind">[] } };
        vectors: { candidateRef: string; vector: readonly number[]; missingMode: StudentGroup["candidates"][number]["missingMode"] }[] }[] } };
  };
  try {
    const content = await readFile(resolve(observationPath), "utf8");
    const captured = content.split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line) as CapturedRequest);
    if (captured.length !== requests.size) throw new Error("request count differs from the captured CLI observations");
    for (const { family, nnCode: { stdout } } of captured) {
      const { requestRef, observation } = stdout.trace;
      const groups = requests.get(requestRef);
      if (!groups || observation.status !== "observed" || !observation.trace.sourceReceipt
        || groups.length !== stdout.modelSelections.length) throw new Error(`missing captured read or candidate groups: ${requestRef}`);
      for (const [index, group] of groups.entries()) {
        const step = stdout.modelSelections[index]!;
        const { context, vectors } = step;
        const receipt = index === 0 ? null : observation.trace.sourceReceipt;
        const expected = context.candidateGroup.candidates.map(candidate => {
          const encoded = vectors.find(vector => vector.candidateRef === candidate.candidateRef);
          if (!encoded) throw new Error(`missing captured candidate vector: ${candidate.candidateRef}`);
          const { candidateRef, optionSemantics, candidateKind } = candidate;
          return { candidateRef, optionSemantics, candidateKind, input: encoded.vector, missingMode: encoded.missingMode };
        });
        if (group.sourceGroup !== family.sourceGroup || group.stepId !== context.stepId
          || group.candidateGroupRef !== context.candidateGroup.candidateGroupRef || context.action.receiptRef !== receipt
          || (group.evidenceRefs[0] ?? null) !== receipt || !isDeepStrictEqual(group.candidates, expected)) {
          throw new Error(`student row or complete candidate group differs from the captured CLI observation: ${group.group_id}`);
        }
      }
      requests.delete(requestRef);
    }
  } catch (error) {
    throw new UnifiedTrainDataError(`Rust declaration observation binding failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function loadVerifiedFitInputs(command: StandardRunnerCommand, config: UnifiedRunnerConfig, searchVersion?: LiteralSearchEncoderVersion) {
  const corpus = requireUnifiedCorpus(config);
  const literalSearch = searchVersion !== undefined;
  const swiftContrast = config.encoderVersion === SWIFT_QUERY_CONTRAST_ENCODER_VERSION;
  const swift = swiftContrast || config.encoderVersion === SWIFT_QUERY_ENCODER_VERSION;
  const swiftAmbiguity = !swiftContrast && swift && config.training?.version === SWIFT_QUERY_AMBIGUITY_VERSION;
  const swiftVersion = swiftContrast ? SWIFT_QUERY_CONTRAST_TRAINED_VERSION
    : swiftAmbiguity ? SWIFT_QUERY_AMBIGUITY_VERSION : SWIFT_QUERY_TRAINED_VERSION;
  if (swift || config.training?.modelId === SWIFT_QUERY_MODEL_ID) {
    const training = config.training;
    if (!swift || config.route.domain !== "swift" || config.route.decisionKind !== "R"
      || config.phase !== "pretraining" || config.command !== "train" || config.warmStart !== undefined
      || (command !== "validate-data" && command !== "train")
      || training?.modelId !== SWIFT_QUERY_MODEL_ID || training.version !== swiftVersion
      || training.optimizer !== "full_batch_sgd" || training.init !== "xavier_uniform"
      || training.learningRate !== 0.025 || training.maxEpochs !== 960 || training.seed !== 20261204
      || training.epochsThisRun !== undefined || training.checkpointPath !== undefined || training.ceilingAmendment !== undefined
      || (corpus.swiftQueryPriorFitConfigPath !== undefined) !== swiftAmbiguity) {
      throw new UnifiedTrainDataError("Swift requires its fixed isolated source-query pretraining recipe");
    }
    await loadMissingModeTableFromFile(resolve(corpus.missingModeTablePath));
  }
  const namedReexports = config.encoderVersion === NAMED_REEXPORT_ENCODER_VERSION;
  const pythonAlias = config.encoderVersion === PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION;
  const pythonAnalysis = pythonAnalysisModel(config.encoderVersion);
  const pythonCall = config.encoderVersion === PYTHON_CALL_ENCODER_VERSION;
  const pythonContext = config.encoderVersion === PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION || pythonAlias || pythonAnalysis !== undefined;
  const pythonSymbols = config.encoderVersion === PYTHON_SYMBOL_ENCODER_VERSION || pythonContext;
  const cpp = config.encoderVersion === CPP_DECLARATION_ENCODER_VERSION;
  const cppReplay = cpp && config.training?.version === CPP_DECLARATION_REPLAY_VERSION;
  const cppCall = config.encoderVersion === CPP_DIRECT_CALL_ENCODER_VERSION;
  const cppTwoHop = config.encoderVersion === CPP_TWO_HOP_ENCODER_VERSION;
  const cppOriginOrder = config.encoderVersion === CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION;
  const cppSinkOrder = config.encoderVersion === CPP_LOCAL_SINK_ORDER_ENCODER_VERSION;
  const cppSinkInvariant = config.encoderVersion === CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION;
  const cppSinkBalanced = cppSinkOrder && config.training?.version === CPP_LOCAL_SINK_ORDER_BALANCED_VERSION;
  const cppSinkReplay = cppSinkOrder && config.training?.version === CPP_LOCAL_SINK_SCOPE_REPLAY_VERSION;
  const cppSinkCompetition = cppSinkOrder && config.training?.version === CPP_LOCAL_SINK_COMPETITION_REPLAY_VERSION;
  const cppSinkBlockOrder = cppSinkOrder && config.training?.version === CPP_LOCAL_SINK_BLOCK_ORDER_REPLAY_VERSION;
  const cppOrigin = cppOriginOrder || config.encoderVersion === CPP_LOCAL_ORIGIN_ENCODER_VERSION;
  const cppSink = cppSinkOrder || cppSinkInvariant || config.encoderVersion === CPP_LOCAL_SINK_ENCODER_VERSION;
  const cppValue = cppOrigin || cppSink;
  const cppOriginTemporal = cppOrigin && !cppOriginOrder && config.training?.version === CPP_LOCAL_ORIGIN_TEMPORAL_REPLAY_VERSION;
  const cppOriginReplay = cppOriginTemporal
    || cppOrigin && !cppOriginOrder && config.training?.version === CPP_LOCAL_ORIGIN_SCOPE_REPLAY_VERSION;
  const cppNamed = config.encoderVersion === CPP_NAMED_CALL_REFS_ENCODER_VERSION;
  const cppComposition = cppTwoHop || cppNamed;
  const rustInnerDoc = config.encoderVersion === RUST_DECLARATION_INNER_DOC_ENCODER_VERSION;
  const rustInnerDocBalanced = rustInnerDoc && config.training?.version === RUST_DECLARATION_INNER_DOC_BALANCED_VERSION;
  const rustDoc = rustInnerDoc || config.encoderVersion === RUST_DECLARATION_DOC_ENCODER_VERSION;
  const rust = rustDoc || config.encoderVersion === RUST_DECLARATION_ENCODER_VERSION;
  const callFrozen = rustCallRelationFrozenVersion(config.encoderVersion);
  const rustCall = callFrozen !== undefined;
  const valueFrozen = rustValueRelationFrozenVersion(config.encoderVersion);
  const rustValue = valueFrozen !== undefined;
  const rustValueOriginal = config.encoderVersion === RUST_VALUE_RELATION_ENCODER_VERSION;
  const rustValueCoverage = rustValueOriginal && config.training?.version === RUST_VALUE_RELATION_COVERAGE_VERSION;
  const sinkScope = config.encoderVersion === RUST_VALUE_SINK_SCOPE_ENCODER_VERSION;
  const rustSink = sinkScope || config.encoderVersion === RUST_VALUE_SINK_ENCODER_VERSION;
  const sinkOrdinal = !sinkScope && rustSink && config.training?.version === RUST_VALUE_SINK_ORDINAL_VERSION;
  const rustModule = config.encoderVersion === RUST_MODULE_LAYOUT_ENCODER_VERSION;
  const pinnedState = config.encoderVersion === RUST_PINNED_CALL_STATE_ENCODER_VERSION;
  const pinnedLegacy = config.encoderVersion === RUST_PINNED_CALL_ENCODER_VERSION;
  const rustPinned = pinnedLegacy || pinnedState;
  const pinnedStateFit = pinnedState && config.training?.version === RUST_PINNED_CALL_STATE_TRAINED_VERSION;
  const pinnedRefined = pinnedLegacy && config.training?.version === RUST_PINNED_CALL_REFINED_VERSION;
  const pinnedBalanced = pinnedRefined || pinnedLegacy && config.training?.version === RUST_PINNED_CALL_BALANCED_VERSION;
  const retainsRustSource = rustCall || rustValue || rustModule;
  const moduleBalanced = rustModule && config.training?.version === RUST_MODULE_LAYOUT_BALANCED_VERSION;
  const rustCallBalanced = config.encoderVersion === RUST_CALL_RELATION_ENCODER_VERSION
    && config.training?.version === RUST_CALL_RELATION_BALANCED_VERSION;
  const rustCallPaired = callFrozen === RUST_CALL_RELATION_LEXICAL_FROZEN_VERSION
    && config.training?.version === RUST_CALL_RELATION_PAIRED_VERSION;
  const rustCallReweighted = rustCallBalanced || rustCallPaired;
  if ((config.training?.modelId === CPP_DECLARATION_MODEL_ID) !== cpp) {
    throw new UnifiedTrainDataError("C++ declaration encoder and model identity must be paired");
  }
  if ((config.training?.modelId === CPP_DIRECT_CALL_MODEL_ID) !== cppCall) {
    throw new UnifiedTrainDataError("C++ direct call encoder and model identity must be paired");
  }
  if ((config.training?.modelId === CPP_TWO_HOP_MODEL_ID) !== cppTwoHop) {
    throw new UnifiedTrainDataError("C++ two-hop encoder and model identity must be paired");
  }
  if ((config.training?.modelId === CPP_LOCAL_ORIGIN_MODEL_ID) !== cppOrigin) {
    throw new UnifiedTrainDataError("C++ local-origin encoder and model identity must be paired");
  }
  if ((config.training?.modelId === CPP_LOCAL_SINK_MODEL_ID) !== cppSink) {
    throw new UnifiedTrainDataError("C++ local-sink encoder and model identity must be paired");
  }
  if ((corpus.cppLocalOriginPriorFitConfigPath !== undefined) !== cppOriginReplay) {
    throw new UnifiedTrainDataError("C++ local origin replay requires its completed fixed first pretraining");
  }
  if ((corpus.cppLocalOriginScopeFitConfigPath !== undefined) !== cppOriginTemporal) {
    throw new UnifiedTrainDataError("C++ temporal replay requires its original scope-balanced fit evidence");
  }
  if ((config.training?.modelId === CPP_NAMED_CALL_REFS_MODEL_ID) !== cppNamed) {
    throw new UnifiedTrainDataError("C++ named-reference encoder and model identity must be paired");
  }
  if ((config.cppDeclarationReplay !== undefined) !== cppReplay) {
    throw new UnifiedTrainDataError("C++ declaration replay requires its fixed predecessor and repeated groups");
  }
  if (cpp || cppCall || cppValue) {
    const training = config.training!;
    const version = cppOriginOrder ? CPP_LOCAL_ORIGIN_ORDER_TRAINED_VERSION
      : cppSinkInvariant ? CPP_LOCAL_SINK_INVARIANT_TRAINED_VERSION
      : cppSinkBlockOrder ? CPP_LOCAL_SINK_BLOCK_ORDER_REPLAY_VERSION
      : cppSinkCompetition ? CPP_LOCAL_SINK_COMPETITION_REPLAY_VERSION
      : cppSinkReplay ? CPP_LOCAL_SINK_SCOPE_REPLAY_VERSION
      : cppSinkBalanced ? CPP_LOCAL_SINK_ORDER_BALANCED_VERSION
      : cppSinkOrder ? CPP_LOCAL_SINK_ORDER_TRAINED_VERSION
      : cppSink ? CPP_LOCAL_SINK_TRAINED_VERSION : cppOriginTemporal ? CPP_LOCAL_ORIGIN_TEMPORAL_REPLAY_VERSION
      : cppOriginReplay ? CPP_LOCAL_ORIGIN_SCOPE_REPLAY_VERSION : cppOrigin ? CPP_LOCAL_ORIGIN_TRAINED_VERSION : cppCall ? CPP_DIRECT_CALL_TRAINED_VERSION
      : cppReplay ? CPP_DECLARATION_REPLAY_VERSION : CPP_DECLARATION_TRAINED_VERSION;
    if ((command !== "validate-data" && command !== "train") || config.command !== "train" || config.phase !== "pretraining" || config.warmStart !== undefined
      || training.version !== version
      || training.init !== "xavier_uniform" || training.optimizer !== "full_batch_sgd"
      || training.learningRate !== 0.025 || training.maxEpochs !== 640 || training.seed !== 20261204
      || training.epochsThisRun !== undefined || training.ceilingAmendment !== undefined || training.checkpointPath !== undefined) {
      throw new UnifiedTrainDataError("C++ requires its fixed one-shot pretraining recipe");
    }
    await loadMissingModeTableFromFile(resolve(corpus.missingModeTablePath));
  }
  if (cppComposition) {
    const training = config.training!;
    const version = cppTwoHop ? CPP_TWO_HOP_TRAINED_VERSION : CPP_NAMED_CALL_REFS_TRAINED_VERSION;
    if ((command !== "validate-data" && command !== "warmstart") || config.command !== "warmstart" || config.phase !== "posttraining"
      || !config.warmStart || training.version !== version || training.init !== "xavier_uniform"
      || training.optimizer !== "full_batch_sgd" || training.learningRate !== 0.005 || training.maxEpochs !== 640 || training.seed !== 20261204
      || training.epochsThisRun !== undefined || training.ceilingAmendment !== undefined || training.checkpointPath !== undefined) {
      throw new UnifiedTrainDataError("C++ composition requires its fixed one-shot posttraining recipe");
    }
  }
  if ((config.training?.modelId === RUST_DECLARATION_MODEL_ID) !== rust) {
    throw new UnifiedTrainDataError("Rust declaration encoder and model identity must be paired");
  }
  if ((config.training?.modelId === RUST_CALL_RELATION_MODEL_ID) !== rustCall) {
    throw new UnifiedTrainDataError("Rust call relation encoder and model identity must be paired");
  }
  if ((config.training?.modelId === RUST_VALUE_RELATION_MODEL_ID) !== rustValue) {
    throw new UnifiedTrainDataError("Rust value encoder and model identity must be paired");
  }
  if ((config.training?.modelId === RUST_VALUE_SINK_MODEL_ID) !== rustSink) {
    throw new UnifiedTrainDataError("Rust sink encoder and model identity must be paired");
  }
  const allowedSinkRecipe = sinkScope
    ? config.training?.version === RUST_VALUE_SINK_SCOPE_FROZEN_VERSION
      ? command === "validate-data" && config.command === "validate-data"
      : config.training?.version === RUST_VALUE_SINK_SCOPE_TRAINED_VERSION
        && config.training.checkpointPath === undefined && (command === "validate-data" || command === "train")
    : (command === "validate-data" || command === "train") && (sinkOrdinal || config.training?.version === RUST_VALUE_SINK_TRAINED_VERSION);
  if (rustSink && (!allowedSinkRecipe || config.phase !== "pretraining" || !config.training || config.warmStart !== undefined
    || config.training.epochsThisRun !== undefined || config.training.ceilingAmendment !== undefined
    || config.training.optimizer !== "full_batch_sgd" || config.training.learningRate !== 0.01
    || config.training.maxEpochs !== 320 || config.training.seed !== 20261104 || config.training.init !== "xavier_uniform")) {
    throw new UnifiedTrainDataError("Rust sink requires the fixed selector pretraining recipe");
  }
  if ((config.rustSinkOrdinalBalance !== undefined) !== sinkOrdinal) {
    throw new UnifiedTrainDataError("Rust sink ordinal balance requires its exact candidate identity and paired group weights");
  }
  if ((corpus.rustSinkPreviousObservationRowsPath !== undefined) !== sinkScope) {
    throw new UnifiedTrainDataError("Rust sink v2 requires the original source observation matrix");
  }
  if ((config.training?.modelId === RUST_MODULE_LAYOUT_MODEL_ID) !== rustModule) {
    throw new UnifiedTrainDataError("Rust module layout encoder and model identity must be paired");
  }
  if ((config.training?.modelId === RUST_PINNED_CALL_MODEL_ID) !== rustPinned) {
    throw new UnifiedTrainDataError("Rust pinned call encoder and model identity must be paired");
  }
  const allowedPinnedRecipe = pinnedState
    ? pinnedStateFit ? config.command === "train" && (command === "validate-data" || command === "train")
      : config.training?.version === RUST_PINNED_CALL_STATE_FROZEN_VERSION && command === "validate-data" && config.command === "validate-data"
    : config.training?.version === RUST_PINNED_CALL_FROZEN_VERSION
    ? command === "validate-data" && config.command === "validate-data"
    : (pinnedBalanced || config.training?.version === RUST_PINNED_CALL_TRAINED_VERSION) && (command === "train" || command === "validate-data");
  if (rustPinned && (!allowedPinnedRecipe || config.phase !== "pretraining" || config.warmStart !== undefined
    || !config.training || config.training.optimizer !== "full_batch_sgd" || config.training.learningRate !== 0.01
    || config.training.maxEpochs !== 320 || config.training.seed !== 20261104 || config.training.init !== "xavier_uniform"
    || config.training.epochsThisRun !== undefined || config.training.ceilingAmendment !== undefined || config.training.checkpointPath !== undefined)) {
    throw new UnifiedTrainDataError("Rust pinned call requires the fixed composition pretraining recipe");
  }
  if ((config.rustPinnedShapeBalance !== undefined) !== (pinnedBalanced || pinnedStateFit)) {
    throw new UnifiedTrainDataError("Rust pinned-call shape weights require the dedicated balanced version");
  }
  if ((corpus.rustPinnedCallPreviousObservationRowsPath !== undefined) !== pinnedState) {
    throw new UnifiedTrainDataError("Rust pinned-call shared state requires prior source-bound observations");
  }
  if ((config.rustModuleTerminalBalance !== undefined) !== moduleBalanced) {
    throw new UnifiedTrainDataError("Rust module terminal balance requires its dedicated candidate identity");
  }
  if ((corpus.rustValuePriorFitConfigPath !== undefined) !== rustValueCoverage) {
    throw new UnifiedTrainDataError("Rust value prior replay requires the coverage trial identity");
  }
  if ((config.rustCallShadowGroupIds !== undefined) !== rustCallReweighted
    || (config.rustCallFirstFitConfigPath !== undefined) !== rustCallReweighted
    || (config.rustCallParentUnknownGroupIds !== undefined) !== rustCallPaired) {
    throw new UnifiedTrainDataError("Rust call shadow weights require the dedicated balanced version and prior fit");
  }
  const headerContrast = rust && config.training?.version === RUST_DECLARATION_HEADER_CONTRAST_VERSION;
  const balanced = headerContrast || rust && config.training?.version === RUST_DECLARATION_BALANCED_VERSION;
  if ((config.rustDeclarationPositiveGroupIds !== undefined) !== (balanced || rustInnerDocBalanced)) {
    throw new UnifiedTrainDataError("Rust declaration group weights require the dedicated balanced candidate version");
  }
  if ((config.rustDeclarationBalanceParentConfigPath !== undefined) !== headerContrast) {
    throw new UnifiedTrainDataError("Rust declaration header contrast requires the original balanced fit config");
  }
  const namedDeclarations = config.encoderVersion === NAMED_DECLARATION_ENCODER_VERSION || namedReexports || pythonSymbols;
  const symbolSelector = config.encoderVersion === SYMBOL_SELECTOR_ENCODER_VERSION || namedDeclarations;
  const route = `${config.route.domain}/${config.route.decisionKind}`;
  const expectedRoute = literalSearch ? "cli/A" : swift ? "swift/R" : pythonSymbols ? "python/R" : cpp || cppCall || cppComposition || cppValue ? "cpp/R"
    : rust || retainsRustSource || rustSink || rustPinned ? "rust/R" : "tsjs/R";
  if (config.dataGate.encoderVersion !== config.encoderVersion || route !== expectedRoute) {
    throw new UnifiedTrainDataError(`training requires the matching ${expectedRoute} data gate`);
  }
  const valueFlowModel = config.training?.modelId === VALUE_FLOW_BRANCH_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_MIRRORED_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_LOCAL_PARAMETER_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_RETURN_ORIGIN_EXPERIMENT_ID;
  if ((valueFlowModel || isValueFlowBranchEncoder(config.encoderVersion))
    && config.training?.modelId !== valueFlowBranchModelId(config.encoderVersion)) {
    throw new UnifiedTrainDataError("value-flow branch training requires the matching model identity and encoder version");
  }
  if ((config.encoderVersion === VALUE_FLOW_SINGLE_SOURCE_ENCODER_VERSION
    || isValueFlowLocalParameterEncoder(config.encoderVersion)
    || config.encoderVersion === VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION
    || config.encoderVersion === VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION)
    && command !== "validate-data" && command !== "warmstart") {
    throw new UnifiedTrainDataError("this value-flow fitting requires a saved initializer and posttraining");
  }
  const symbolModelId = pythonAnalysis?.id ?? (pythonAlias ? PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID : pythonContext ? PYTHON_SYMBOL_CONTEXT_MODEL_ID
    : pythonSymbols ? PYTHON_SYMBOL_MODEL_ID : namedReexports ? NAMED_REEXPORT_MODEL_ID
    : namedDeclarations ? NAMED_DECLARATION_MODEL_ID : SYMBOL_SELECTOR_MODEL_ID);
  if (config.training !== undefined && ((config.training.modelId === symbolModelId) !== symbolSelector
    || (!symbolSelector && [NAMED_DECLARATION_MODEL_ID, NAMED_REEXPORT_MODEL_ID, PYTHON_SYMBOL_MODEL_ID,
      PYTHON_SYMBOL_CONTEXT_MODEL_ID, PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID, PYTHON_CALL_MODEL_ID,
      PYTHON_LOCAL_VALUE_MODEL_ID].includes(config.training.modelId)))) {
    throw new UnifiedTrainDataError("symbol-selector training requires the matching model identity and encoder version");
  }
  const pythonTrainingVersion = pythonAnalysis ? [pythonAnalysis.trained] : pythonAlias ? [PYTHON_STATIC_ALIAS_TRAINED_VERSION] : pythonContext
    ? [PYTHON_SYMBOL_CONTEXT_TRAINED_VERSION, PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION]
    : [PYTHON_SYMBOL_TRAINED_VERSION];
  if (pythonSymbols && !pythonTrainingVersion.some(version => version === config.training?.version)) {
    throw new UnifiedTrainDataError("Python symbol training requires the dedicated binding candidate version");
  }
  if (pythonSymbols) await loadMissingModeTableFromFile(resolve(corpus.missingModeTablePath));
  if (rust) {
    if ((command !== "validate-data" && command !== "warmstart") || config.phase !== "posttraining"
      || config.training?.modelId !== RUST_DECLARATION_MODEL_ID
      || !(rustInnerDoc ? [RUST_DECLARATION_INNER_DOC_TRAINED_VERSION, RUST_DECLARATION_INNER_DOC_BALANCED_VERSION].includes(config.training.version)
        : rustDoc ? [RUST_DECLARATION_DOC_TRAINED_VERSION, RUST_DECLARATION_MACRO_REPLAY_VERSION].includes(config.training.version)
        : RUST_DECLARATION_TRAINED_VERSIONS.includes(config.training.version))) {
      throw new UnifiedTrainDataError("Rust declaration fitting requires the dedicated warmstart candidate identity");
    }
    await loadMissingModeTableFromFile(resolve(corpus.missingModeTablePath));
  }
  if (rustCall) {
    const lexicalValidation = callFrozen === RUST_CALL_RELATION_LEXICAL_FROZEN_VERSION
      && command === "validate-data" && config.training?.version === callFrozen;
    const lexicalFit = callFrozen === RUST_CALL_RELATION_LEXICAL_FROZEN_VERSION
      && config.training?.version === RUST_CALL_RELATION_LEXICAL_TRAINED_VERSION;
    const originalFit = config.encoderVersion === RUST_CALL_RELATION_ENCODER_VERSION
      && (config.training?.version === RUST_CALL_RELATION_TRAINED_VERSION || rustCallBalanced);
    if ((command !== "validate-data" && command !== "warmstart") || config.phase !== "posttraining"
      || !(originalFit || lexicalValidation || lexicalFit || rustCallPaired)) {
      throw new UnifiedTrainDataError("Rust call relation fitting requires the dedicated warmstart candidate identity");
    }
    await loadMissingModeTableFromFile(resolve(corpus.missingModeTablePath));
  }
  if (rustValue) {
    const trained = isTrainedRustValueRelationVersion(config.encoderVersion, config.training?.version);
    const allowedValidation = command === "validate-data" && (config.training?.version === valueFrozen || trained);
    const allowedFit = command === "warmstart" && trained;
    if (!(allowedValidation || allowedFit) || config.phase !== "posttraining") {
      throw new UnifiedTrainDataError("Rust value requires the matching posttraining profile");
    }
    await loadMissingModeTableFromFile(resolve(corpus.missingModeTablePath));
  }
  if (rustModule) {
    const moduleFit = (moduleBalanced || config.training?.version === RUST_MODULE_LAYOUT_TRAINED_VERSION) && command === "warmstart";
    const moduleValidation = command === "validate-data"
      && [RUST_MODULE_LAYOUT_FROZEN_VERSION, RUST_MODULE_LAYOUT_TRAINED_VERSION, RUST_MODULE_LAYOUT_BALANCED_VERSION].includes(config.training?.version ?? "");
    if (!(moduleValidation || moduleFit) || config.phase !== "posttraining") {
      throw new UnifiedTrainDataError("Rust module layout requires its dedicated posttraining profile");
    }
    await loadMissingModeTableFromFile(resolve(corpus.missingModeTablePath));
  }
  if (namedDeclarations && command !== "validate-data" && command !== "warmstart") {
    throw new UnifiedTrainDataError("named declaration fitting requires a saved initializer and posttraining");
  }
  if (literalSearch) {
    try {
      await validateLiteralSearchResources({
        thresholdsPath: resolve(config.dataGate.thresholdsPath),
        missingModeTablePath: resolve(corpus.missingModeTablePath),
        slotMapPath: corpus.slotMapPath === undefined ? null : resolve(corpus.slotMapPath),
      }, searchVersion);
    } catch (error) {
      throw new UnifiedTrainDataError(error instanceof Error ? error.message : String(error));
    }
  }
  const admissions = await loadUnifiedFamilyAdmissions(corpus.admissionsPath);
  const student = await loadStudentRowsFile(resolve(corpus.studentRowsPath), { checkGroupMetadata: true });
  const supervision = await loadSupervisionRowsFile(resolve(corpus.supervisionRowsPath));
  const labels = new Map(supervision.map(row => [row.group_id, row]));
  if (student.length !== supervision.length || labels.size !== supervision.length) {
    throw new UnifiedTrainDataError("student and supervision groups differ");
  }
  if (rustValueCoverage) await requirePriorRustValueFit(config, student, labels, admissions);
  const replay = pythonSymbols || rust || retainsRustSource || cppComposition ? await requireParentReplay(config, student, supervision, admissions) : undefined;
  const parentGroups = replay?.parentGroups;
  const gateStudent: StudentGroup[] = [];
  const gateSupervision: SupervisionRow[] = [];
  for (const group of student) {
    requireAdmittedTrainingSource(admissions, group.sourceGroup);
    requireAdmittedSourcePartition(admissions, group.sourceGroup, group.partition);
    const label = labels.get(group.group_id);
    if (label?.sourceGroup !== group.sourceGroup || label.sampleId !== group.sampleId
      || group.encoderVersion !== config.encoderVersion || group.candidateEnumeration !== "complete") {
      throw new UnifiedTrainDataError(`invalid training group ${group.group_id}`);
    }
    if (literalSearch || swift) {
      gateStudent.push(group);
      gateSupervision.push(label);
      continue;
    }
    if (rust || retainsRustSource || rustSink || rustPinned || cpp || cppCall || cppComposition || cppValue) {
      if (rust && !parentGroups?.has(group.group_id)) validateRustDeclarationGroup(group, label, rustDoc, rustInnerDoc);
      gateStudent.push(group);
      gateSupervision.push(label);
      continue;
    }
    if (symbolSelector) {
      const pythonAnalysisGroup = pythonAnalysis !== undefined && !parentGroups?.has(group.group_id);
      const positionalActions = ["read_file", "verify_binding", "insufficient_evidence"];
      const aliasGroup = namedReexports && group.candidates.some(candidate =>
        candidate.optionSemantics === "verify_alias_binding" || candidate.input[25] === 1 || candidate.input[26] === 1);
      const pyAliasGroup = pythonAlias && (group.candidates.some(candidate =>
        candidate.optionSemantics === "read_module" || candidate.optionSemantics === "verify_target")
        || (group.candidates.length === 1 && group.candidates[0]?.optionSemantics === "insufficient_evidence"
          && group.candidates[0].input[22] === 1 && group.candidates[0].input[23] === 1));
      const named = namedDeclarations && !aliasGroup && !pyAliasGroup && !pythonAnalysisGroup
        && group.candidates.every(candidate => candidate.input.slice(0, 16).every(value => value === 0));
      const pythonPosition = pythonSymbols && !named && !pyAliasGroup && group.candidates.some(candidate => candidate.input[50] !== 0);
      const namedKinds = new Set(Object.keys(namedDeclarationActionSlots));
      const allowedRefs = new Set(label.goldAllowedCandidateRefs);
      const labelsByVector = new Map<string, boolean>();
      const multiplicity = new Map<string, number>();
      const canonicalAllowed: string[] = [];
      if (group.partition !== "TRAIN" || label.partition !== "TRAIN" || label.labelMissing || allowedRefs.size === 0) {
        throw new UnifiedTrainDataError(`symbol selector requires complete TRAIN supervision for ${group.group_id}`);
      }
      const canonical = group.candidates.map(candidate => {
        const input = candidate.input;
        const allowed = allowedRefs.delete(candidate.candidateRef);
        const positionalAction = positionalActions.indexOf(candidate.optionSemantics);
        const namedSlot = namedDeclarationActionSlots[candidate.optionSemantics as NamedDeclarationActionKind];
        const valid = pythonAnalysisGroup ? isPythonAnalysisAction(candidate, group.candidates[0]!.input, pythonCall)
          : pyAliasGroup ? isPythonAliasAction(candidate, group.candidates[0]!.input)
          : pythonPosition ? isPythonBindingAction(candidate, group.candidates[0]!.input, pythonContext)
          : aliasGroup ? isNamedReexportAction(candidate, group.candidates[0]!.input)
          : named ? namedKinds.has(candidate.optionSemantics)
          && input.slice(16, 20).every((value, offset) => value === Number(offset + 16 === namedSlot))
          && input.slice(20, 25).every((value, offset) => (value === 0 || value === 1)
            && value === group.candidates[0]!.input[20 + offset])
          && input.slice(25).every(value => value === 0)
          : positionalAction !== -1
            && positionalActions.every((_, slot) => input[slot] === Number(slot === positionalAction))
            && input.slice(3, 16).every(value => value === -1 || value === 0 || value === 1)
            && input.slice(16).every(value => value === 0);
        if (!valid || candidate.candidateKind !== "action") {
          throw new UnifiedTrainDataError(`invalid symbol selector action vector for ${group.group_id}`);
        }
        const key = JSON.stringify(input);
        const previous = labelsByVector.get(key);
        if (previous !== undefined && previous !== allowed) {
          throw new UnifiedTrainDataError(`identical symbol selector candidates have conflicting supervision in ${group.group_id}`);
        }
        labelsByVector.set(key, allowed);
        const ordinal = multiplicity.get(key) ?? 0;
        multiplicity.set(key, ordinal + 1);
        const candidateRef = `${key}:${ordinal}`;
        if (allowed) canonicalAllowed.push(candidateRef);
        return { ...candidate, candidateRef };
      });
      const stopCount = group.candidates.filter(candidate => candidate.optionSemantics === "insufficient_evidence").length;
      const shape = pythonAnalysisGroup ? stopCount === 1 && label.goldAllowedCandidateRefs.length === 1
        && (pythonCall || group.candidates[0]?.input[24] === 1 ? group.candidates.length === 2 : group.candidates.length > 1)
        : pyAliasGroup ? stopCount === 1 && label.goldAllowedCandidateRefs.length === 1
        && (group.candidates[0]?.input[23] === 1 || group.candidates.length === 2)
        : aliasGroup ? stopCount === 1 && group.candidates.length > 1 && label.goldAllowedCandidateRefs.length === 1
        : named ? group.candidates.length === new Set(group.candidates.map(candidate => candidate.optionSemantics)).size
        && (group.candidates.length === 1 || !group.candidates.some(candidate => candidate.optionSemantics === "insufficient_evidence"))
        && label.goldAllowedCandidateRefs.length === 1
        : stopCount === 1 && (!pythonPosition || label.goldAllowedCandidateRefs.length === 1);
      if (allowedRefs.size !== 0 || !shape) {
        throw new UnifiedTrainDataError(`invalid allowed actions or stop action count for ${group.group_id}`);
      }
      gateStudent.push({ ...group, candidates: canonical });
      gateSupervision.push({ ...label, goldAllowedCandidateRefs: canonicalAllowed.sort() });
      continue;
    }
    const semantics = new Map(group.candidates.map(candidate => [candidate.candidateRef, candidate.optionSemantics]));
    const [allowed, ...otherAllowed] = label.goldAllowedCandidateRefs;
    const answer = allowed === undefined ? undefined : semantics.get(allowed);
    if (group.partition !== "TRAIN" || label.partition !== "TRAIN" || label.labelMissing
      || otherAllowed.length !== 0 || (answer !== "judge=true" && answer !== "judge=false")
      || group.candidates.length !== 3 || semantics.size !== 3
      || ["judge=true", "judge=false", "judge=unknown"].some(option =>
        group.candidates.filter(candidate => candidate.optionSemantics === option && candidate.candidateKind === "relation").length !== 1)) {
      throw new UnifiedTrainDataError(`value-flow TRAIN group requires three judge actions and one true or false label: ${group.group_id}`);
    }
    // Candidate references are local to the group. Compare the same semantic
    // options across groups when checking identical inputs for conflicting gold.
    gateStudent.push({ ...group, candidates: group.candidates.map(candidate => ({ ...candidate, candidateRef: candidate.optionSemantics })) });
    gateSupervision.push({ ...label, goldAllowedCandidateRefs: [answer] });
  }
  if (swift) await requireSwiftQueryFitReceipts(corpus, student, labels, config.dataGate.thresholdsPath);
  if (swiftAmbiguity) {
    const prior = JSON.parse(await readFile(resolve(corpus.swiftQueryPriorFitConfigPath!), "utf8")) as UnifiedRunnerConfig;
    const priorCorpus = requireUnifiedCorpus(prior);
    const { swiftQueryPriorFitConfigPath: _priorPath, ...evidence } = corpus;
    const report = JSON.parse(await readFile(resolve(prior.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
    if (prior.command !== "train" || prior.phase !== config.phase || prior.warmStart !== undefined
      || !isDeepStrictEqual(prior.route, config.route) || !isDeepStrictEqual(prior.dataGate, config.dataGate)
      || !isDeepStrictEqual(prior.training, { ...config.training, version: SWIFT_QUERY_TRAINED_VERSION })
      || !isDeepStrictEqual(priorCorpus, { ...evidence, packagePath: priorCorpus.packagePath })
      || report.status !== "failed" || report.error?.code !== "SWIFT_QUERY_FIT_INCOMPLETE" || report.committedOptimizerSteps !== 960
      || resolve(config.outputDir) === resolve(prior.outputDir) || resolve(corpus.packagePath) === resolve(priorCorpus.packagePath)) {
      throw new UnifiedTrainDataError("Swift ambiguity fitting requires the original fixed fit and identical TRAIN corpus");
    }
  }
  if (rust && parentGroups) await requireRustObservationChains(student, parentGroups, corpus.rustObservationRowsPath);
  if (retainsRustSource) {
    if (!parentGroups || !replay?.initializerTensors || !config.warmStart) {
      throw new UnifiedTrainDataError("Rust retained-source training requires the frozen initializer and complete parent replay");
    }
    const thresholds = await loadFeatureThresholdsFromFile(resolve(config.dataGate.thresholdsPath), config.encoderVersion);
    const currentGroups = student.filter(group => !parentGroups.has(group.group_id));
    if (rustCall) {
      await requireRustCallFitReceipts(corpus.rustCallObservationRowsPath, currentGroups, labels, thresholds,
        config.warmStart.sourcePackagePath, replay.initializerTensors);
    } else if (rustValue) {
      await requireRustValueFitReceipts(corpus.rustValueObservationRowsPath, corpus.rustValueOracleRowsPath, currentGroups, labels, thresholds,
        config.warmStart.sourcePackagePath, replay.initializerTensors);
    } else {
      await requireRustModuleFitReceipts(corpus.rustModuleObservationRowsPath, corpus.rustModuleOracleRowsPath, corpus.rustModuleDiagnosticPackagePaths,
        currentGroups, labels, config.warmStart.sourcePackagePath, replay.initializerTensors);
    }
  }
  if (rustSink) {
    await requireRustSinkFitReceipts(corpus, student, labels, config.encoderVersion, config.dataGate.thresholdsPath);
  }
  let pinnedOriginalSteps: ReadonlyMap<string, string> | undefined;
  if (rustPinned) {
    await requireRustPinnedCallResources(config.dataGate.thresholdsPath, corpus.missingModeTablePath, config.encoderVersion);
    pinnedOriginalSteps = await requireRustPinnedCallFitReceipts(corpus, student, labels, config.encoderVersion);
  }
  if (cpp) {
    await requireCppDeclarationFitReceipts(corpus, student, labels, config.dataGate.thresholdsPath);
  }
  if (cppCall) {
    await requireCppDirectCallFitReceipts(corpus, student, labels, config.dataGate.thresholdsPath);
  }
  if (cppTwoHop) {
    await requireCppTwoHopFitReceipts(corpus, student, labels, config.dataGate.thresholdsPath, parentGroups!);
  }
  let retainedOriginGroups: ReadonlySet<string> | undefined;
  if (cppOriginReplay) {
    const prior = JSON.parse(await readFile(resolve(corpus.cppLocalOriginPriorFitConfigPath!), "utf8")) as UnifiedRunnerConfig;
    const priorCorpus = requireUnifiedCorpus(prior);
    if (prior.command !== "train" || prior.phase !== config.phase || prior.encoderVersion !== config.encoderVersion
      || prior.warmStart !== undefined || !isDeepStrictEqual(prior.route, config.route)
      || !isDeepStrictEqual(prior.training, { ...config.training, version: CPP_LOCAL_ORIGIN_TRAINED_VERSION })
      || prior.dataGate.thresholdsPath !== config.dataGate.thresholdsPath || priorCorpus.missingModeTablePath !== corpus.missingModeTablePath
      || resolve(prior.outputDir) === resolve(config.outputDir) || resolve(priorCorpus.packagePath) === resolve(corpus.packagePath)) {
      throw new UnifiedTrainDataError("C++ origin replay requires its first-fit recipe, resources and a new output");
    }
    const [priorStudent, priorLabels, priorAdmissions, priorReport] = await Promise.all([
      loadStudentRowsFile(resolve(priorCorpus.studentRowsPath), { checkGroupMetadata: true }),
      loadSupervisionRowsFile(resolve(priorCorpus.supervisionRowsPath)),
      loadUnifiedFamilyAdmissions(priorCorpus.admissionsPath),
      readFile(resolve(prior.outputDir, "run-report.json"), "utf8").then(text => JSON.parse(text) as UnifiedRunnerReport),
    ]);
    if (priorReport.status !== "completed" || priorReport.counts?.trainableGroups !== 42 || priorStudent.length !== 44
      || priorReport.counts.studentRows !== 97 || priorReport.committedOptimizerSteps !== 640
      || resolve(priorReport.paths.packagePath ?? "") !== resolve(priorCorpus.packagePath)
      || priorAdmissions.size !== 13 || admissions.size !== 17) {
      throw new UnifiedTrainDataError("C++ origin replay must retain the qualified source evidence of the completed first fit");
    }
    const oldById = new Map(student.map(group => [group.group_id, group]));
    if (priorStudent.some(group => !isDeepStrictEqual(oldById.get(group.group_id), group))
      || priorLabels.some(label => !isDeepStrictEqual(labels.get(label.group_id), label))
      || [...priorAdmissions].some(([family, admission]) => !isDeepStrictEqual(admissions.get(family), admission))) {
      throw new UnifiedTrainDataError("C++ origin replay altered the original student, supervision or source admission");
    }
    retainedOriginGroups = new Set(priorStudent.map(group => group.group_id));
    await requireCppLocalOriginFitReceipts(priorCorpus, priorStudent, new Map(priorLabels.map(row => [row.group_id, row])), config.dataGate.thresholdsPath);
    await requireCppLocalOriginFitReceipts(corpus, student.filter(group => !retainedOriginGroups!.has(group.group_id)), labels,
      config.dataGate.thresholdsPath, "scope");
    if (cppOriginTemporal) {
      const scope = JSON.parse(await readFile(resolve(corpus.cppLocalOriginScopeFitConfigPath!), "utf8")) as UnifiedRunnerConfig;
      const scopeCorpus = requireUnifiedCorpus(scope);
      const report = JSON.parse(await readFile(resolve(scope.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
      const checkpoint = await loadUnifiedTrainingCheckpointFromFile(`${scopeCorpus.packagePath}.checkpoint.json`);
      const { cppLocalOriginScopeFitConfigPath: _scopePath, ...replayCorpus } = corpus;
      if (scope.command !== "train" || scope.phase !== config.phase || scope.encoderVersion !== config.encoderVersion
        || scope.warmStart || !isDeepStrictEqual(scope.route, config.route) || !isDeepStrictEqual(scope.dataGate, config.dataGate)
        || !isDeepStrictEqual(scope.training, { ...config.training, version: CPP_LOCAL_ORIGIN_SCOPE_REPLAY_VERSION })
        || !isDeepStrictEqual(scopeCorpus, { ...replayCorpus, packagePath: scopeCorpus.packagePath })
        || resolve(scope.outputDir) === resolve(config.outputDir) || resolve(scopeCorpus.packagePath) === resolve(corpus.packagePath)
        || report.status !== "failed" || report.error?.code !== "CPP_LOCAL_ORIGIN_FIT_INCOMPLETE" || report.committedOptimizerSteps !== 640
        || checkpoint.completedEpochs !== 640 || checkpoint.version !== CPP_LOCAL_ORIGIN_SCOPE_REPLAY_VERSION) {
        throw new UnifiedTrainDataError("C++ temporal replay requires the retained fixed-budget scope fit failure and original data");
      }
    }
  } else if (cppOrigin) {
    await requireCppLocalOriginFitReceipts(corpus, student, labels, config.dataGate.thresholdsPath, cppOriginOrder ? "order" : "initial");
  }
  if (cppNamed) {
    await requireCppNamedReferenceFitReceipts(corpus, student, labels, config.dataGate.thresholdsPath, parentGroups!);
  }
  if (cppSink) {
    await requireCppLocalSinkFitReceipts(corpus, student, labels, config.dataGate.thresholdsPath,
      cppSinkInvariant ? "invariant" : cppSinkBlockOrder ? "block-order" : cppSinkCompetition ? "competition"
        : cppSinkReplay ? "scope" : cppSinkOrder ? "order" : "initial");
  }
  if (pythonSymbols || rust || retainsRustSource || rustSink || rustPinned || cpp || cppCall || cppComposition || cppValue) {
    requireConsistentRankings(student, labels,
      rust ? "Rust declaration" : rustCall ? "Rust call relation" : rustValue ? "Rust value"
        : rustModule ? "Rust module" : rustSink ? "Rust sink" : rustPinned ? "Rust pinned call"
          : cpp ? "C++ declaration" : cppCall ? "C++ direct call" : cppTwoHop ? "C++ two hop"
          : cppOrigin ? "C++ local origin" : cppSink ? "C++ local sink" : cppNamed ? "C++ named reference" : "Python symbol");
  }
  const rows = dataGateRowsForRunner(gateStudent, gateSupervision, config.route);
  const observedGroups = buildEncodedGroups(student, supervision);
  const excludeSingletons = pythonAnalysis !== undefined || rust || retainsRustSource || rustSink || rustPinned || cppValue;
  const competing = excludeSingletons ? observedGroups.filter(group => group.candidates.length > 1) : observedGroups;
  let groups = competing;
  let optimizationWeight: number | undefined;
  let optimizationGroupWeights: UnifiedRunnerCounts["optimizationGroupWeights"];
  if (swiftAmbiguity) {
    const weights = competing.map(group => {
      const allowed = group.allowedCandidateRefs[0];
      const input = group.candidates[0]!.input;
      return allowed === "DEFER" && (input[23] === 1 || input[25] === 1) && input[41]! > 1 / 3 ? 4 : 1;
    });
    if (competing.length !== 74 || weights.filter(weight => weight === 4).length !== 2) {
      throw new UnifiedTrainDataError("Swift requires the two retained ambiguity groups and the complete 74-group corpus");
    }
    groups = competing.map((group, index) => ({ ...group, weight: weights[index]! }));
    optimizationGroupWeights = groups.map(group => ({ groupRef: group.groupRef, weight: group.weight! }));
    optimizationWeight = weights.reduce<number>((total, weight) => total + weight, 0);
  }
  if (cppSinkBalanced) {
    const weights = competing.map(group =>
      group.candidates.filter(candidate => candidate.candidateRef.startsWith("read@") && candidate.input[55]! >= 0).length > 1 ? 2 : 1);
    if (competing.length !== 38 || weights.filter(weight => weight === 2).length !== 5) {
      throw new UnifiedTrainDataError("C++ sink order balance requires all five observed multi-read groups");
    }
    const total = weights.reduce<number>((sum, weight) => sum + weight, 0);
    groups = competing.map((group, index) => ({ ...group, weight: weights[index]! / total }));
    optimizationGroupWeights = groups.map(group => ({ groupRef: group.groupRef, weight: group.weight! }));
    optimizationWeight = optimizationGroupWeights.reduce((sum, group) => sum + group.weight, 0);
  }
  if (cppOriginReplay) {
    if (observedGroups.length !== 63 || competing.length !== 61
      || competing.filter(group => retainedOriginGroups!.has(group.groupRef)).length !== 42) {
      throw new UnifiedTrainDataError("C++ origin replay requires its fixed 42 old and 19 new competitive groups");
    }
    const temporalGroups = new Set<string>();
    if (cppOriginTemporal) {
      const writes = new Set(student.filter(group => group.semanticStratum === "write").map(group => group.group_id));
      for (const group of competing) {
        if (retainedOriginGroups!.has(group.groupRef) && writes.has(group.groupRef)
          && group.candidates.some(item => group.allowedCandidateRefs.includes(item.candidateRef) && item.input[47] === 1)
          && group.candidates.some(item => !group.allowedCandidateRefs.includes(item.candidateRef) && item.input[47] === 0)) {
          temporalGroups.add(group.groupRef);
        }
      }
      if (temporalGroups.size !== 3) throw new UnifiedTrainDataError("C++ temporal replay requires all three fixed prior-write contrast groups");
    }
    const oldWeight = 42 + 4 * temporalGroups.size;
    groups = competing.map(group => ({ ...group, weight: retainedOriginGroups!.has(group.groupRef)
      ? 0.67 * (temporalGroups.has(group.groupRef) ? 5 : 1) / oldWeight : 0.33 / 19 }));
    optimizationGroupWeights = groups.map(group => ({ groupRef: group.groupRef, weight: group.weight! }));
    optimizationWeight = optimizationGroupWeights.reduce((sum, group) => sum + group.weight, 0);
  }
  if (cppCall) {
    const shapes = new Map<string, number>();
    const keys = competing.map(group => {
      const key = JSON.stringify(group.candidates.map(candidate => JSON.stringify([
        candidate.input, group.allowedCandidateRefs.includes(candidate.candidateRef),
      ])).sort());
      shapes.set(key, (shapes.get(key) ?? 0) + 1);
      return key;
    });
    if (competing.length !== 49 || shapes.size !== 18) {
      throw new UnifiedTrainDataError("C++ direct call requires the fixed 49 groups and 18 complete vector shapes");
    }
    groups = competing.map((group, index) => ({ ...group, weight: 0.15 / competing.length + 0.85 / (shapes.size * shapes.get(keys[index]!)!) }));
    optimizationGroupWeights = groups.map(group => ({ groupRef: group.groupRef, weight: group.weight! }));
    optimizationWeight = optimizationGroupWeights.reduce((sum, group) => sum + group.weight, 0);
  }
  if (cppComposition) {
    const retainedWeights = new Map(replay?.cppParentWeights?.map(group => [group.groupRef, group.weight]));
    const additions = competing.filter(group => !parentGroups!.has(group.groupRef));
    const key = (group: EncodedGroup) => JSON.stringify(group.candidates.map(candidate => JSON.stringify([
      candidate.input, group.allowedCandidateRefs.includes(candidate.candidateRef),
    ])).sort());
    const shapes = new Map<string, number>();
    for (const group of additions) {
      const shape = key(group);
      shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
    }
    const expectedAdded = cppTwoHop ? 43 : 66;
    const expectedShapes = cppTwoHop ? 16 : 36;
    if (competing.length !== 49 + expectedAdded || additions.length !== expectedAdded || shapes.size !== expectedShapes || retainedWeights.size !== 49
      || [...parentGroups!].some(group => !Number.isFinite(retainedWeights.get(group)) || retainedWeights.get(group)! <= 0)
      || Math.abs([...retainedWeights.values()].reduce((sum, weight) => sum + weight, 0) - 1) > 1e-12) {
      throw new UnifiedTrainDataError("C++ composition requires the fixed groups and the original one-hop replay weights");
    }
    groups = competing.map(group => ({ ...group, weight: parentGroups!.has(group.groupRef) ? 0.75 * retainedWeights.get(group.groupRef)!
      : 0.25 * (0.15 / additions.length + 0.85 / (shapes.size * shapes.get(key(group))!)) }));
    optimizationGroupWeights = groups.map(group => ({ groupRef: group.groupRef, weight: group.weight! }));
    optimizationWeight = optimizationGroupWeights.reduce((sum, group) => sum + group.weight, 0);
  }
  if (cppReplay) {
    const { baseFitConfigPath, repeatedGroupRefs } = config.cppDeclarationReplay!;
    const base = JSON.parse(await readFile(resolve(baseFitConfigPath), "utf8")) as UnifiedRunnerConfig;
    const baseCorpus = requireUnifiedCorpus(base);
    if (base.command !== "train" || base.phase !== config.phase || base.encoderVersion !== config.encoderVersion
      || base.warmStart !== undefined || base.cppDeclarationReplay !== undefined
      || !isDeepStrictEqual(base.training, { ...config.training, version: CPP_DECLARATION_TRAINED_VERSION })
      || !isDeepStrictEqual(base.route, config.route) || !isDeepStrictEqual(base.dataGate, config.dataGate)
      || !isDeepStrictEqual(baseCorpus, { ...corpus, packagePath: baseCorpus.packagePath })
      || resolve(base.outputDir) === resolve(config.outputDir)
      || resolve(baseCorpus.packagePath) === resolve(corpus.packagePath)) {
      throw new UnifiedTrainDataError("C++ declaration replay must retain its original recipe, sources and resources in a new output");
    }
    const report = JSON.parse(await readFile(resolve(base.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
    const checkpointPath = unifiedCheckpointPath(base);
    const checkpoint = await loadUnifiedTrainingCheckpointFromFile(checkpointPath);
    if (report.command !== "train" || report.status !== "failed" || report.optimizerSteps !== 640
      || report.committedOptimizerSteps !== 640 || report.counts?.studentRows !== 113 || report.counts.trainableGroups !== 46
      || report.packageReload !== null || report.checkpointReload?.tensorsMatch !== true
      || report.paths.checkpointPath !== checkpointPath || !isDeepStrictEqual(report.dataGate?.rows, rows)
      || !report.error || !("code" in report.error) || report.error.code !== "CPP_DECLARATION_FIT_INCOMPLETE"
      || checkpoint.version !== CPP_DECLARATION_TRAINED_VERSION || checkpoint.modelId !== CPP_DECLARATION_MODEL_ID
      || checkpoint.encoderVersion !== config.encoderVersion || !isDeepStrictEqual(checkpoint.route, config.route)
      || checkpoint.completedEpochs !== 640 || checkpoint.warmStart !== undefined
      || checkpoint.resources.thresholdsRef !== config.dataGate.thresholdsPath
      || checkpoint.resources.missingModeTableRef !== corpus.missingModeTablePath
      || !isDeepStrictEqual(checkpoint.recipe, { optimizer: "full_batch_sgd", momentum: 0, learningRate: 0.025,
        maxEpochs: 640, seed: 20261204, init: "xavier_uniform" })) {
      throw new UnifiedTrainDataError("C++ declaration replay must match the first fit's failed checkpoint and original TRAIN rows");
    }
    const weighted = competing.map(group => {
      const gold = group.candidates.find(candidate => group.allowedCandidateRefs.includes(candidate.candidateRef))!;
      const repeated = gold.optionSemantics === "judge=unknown"
        || (gold.optionSemantics === "DEFER" && gold.input[31] === 1 && gold.input[22] === 0);
      return { ...group, weight: repeated ? 5 : 1 };
    });
    const repeats = weighted.filter(group => group.weight === 5).map(group => group.groupRef);
    const failures = competing.filter(group => scoreTsJsSymbolGroup(
      group.candidates.map(candidate => ({ candidateRef: candidate.candidateRef, vector: candidate.input })), checkpoint.tensors,
    ).selected?.candidateRef !== group.allowedCandidateRefs[0]).map(group => group.groupRef);
    optimizationWeight = weighted.reduce((sum, group) => sum + group.weight, 0);
    if (weighted.length !== 46 || repeats.length !== 2 || optimizationWeight !== 54
      || !isDeepStrictEqual([...repeats].sort(), [...failures].sort())
      || !isDeepStrictEqual([...repeats].sort(), [...repeatedGroupRefs].sort())) {
      throw new UnifiedTrainDataError("C++ declaration replay must repeat the two original failures and retain total weight 54");
    }
    optimizationGroupWeights = weighted.map(({ groupRef, weight }) => ({ groupRef, weight }));
    groups = weighted;
  }
  if (pinnedStateFit) {
    const { baseFitConfigPath, weights } = config.rustPinnedShapeBalance!;
    const base = JSON.parse(await readFile(resolve(baseFitConfigPath), "utf8")) as UnifiedRunnerConfig;
    const baseCorpus = requireUnifiedCorpus(base);
    const report = JSON.parse(await readFile(resolve(base.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
    const originalWeights = report.counts?.optimizationGroupWeights;
    if (base.command !== "train" || base.phase !== config.phase || base.encoderVersion !== RUST_PINNED_CALL_ENCODER_VERSION
      || !isDeepStrictEqual(base.training, { ...config.training, version: RUST_PINNED_CALL_REFINED_VERSION })
      || !isDeepStrictEqual(base.route, config.route) || base.warmStart !== undefined
      || baseCorpus.rustPinnedCallObservationRowsPath !== corpus.rustPinnedCallPreviousObservationRowsPath
      || resolve(base.outputDir) === resolve(config.outputDir) || resolve(baseCorpus.packagePath) === resolve(corpus.packagePath)
      || report.status !== "completed" || report.optimizerSteps !== 320 || report.committedOptimizerSteps !== 320
      || report.counts?.studentRows !== 81 || report.counts.trainableGroups !== 32 || report.counts.optimizationWeight !== 21
      || originalWeights?.length !== 32 || !isDeepStrictEqual(originalWeights, base.rustPinnedShapeBalance?.weights)
      || observedGroups.length !== 32 || competing.length !== 32 || pinnedOriginalSteps?.size !== 32) {
      throw new UnifiedTrainDataError("Rust pinned-call v2 requires the completed 21-weight fit and all original observations");
    }
    const [priorStudent, priorSupervision] = await Promise.all([
      loadStudentRowsFile(baseCorpus.studentRowsPath, { checkGroupMetadata: true }),
      loadSupervisionRowsFile(baseCorpus.supervisionRowsPath),
    ]);
    const groupByStep = new Map(priorStudent.map(group => [group.stepId, group.group_id]));
    const priorLabels = new Map(priorSupervision.map(row => [row.group_id, row.goldAllowedCandidateRefs]));
    const weightByGroup = new Map(originalWeights.map(row => [row.groupRef, row.weight]));
    const approved = competing.map(group => {
      const originalGroup = groupByStep.get(pinnedOriginalSteps.get(group.groupRef)!);
      const weight = originalGroup === undefined ? undefined : weightByGroup.get(originalGroup);
      if (weight === undefined || !Number.isFinite(weight) || weight <= 0
        || !isDeepStrictEqual(priorLabels.get(originalGroup!), group.allowedCandidateRefs)) {
        throw new UnifiedTrainDataError("Rust pinned-call v2 must retain the original group weight and gold");
      }
      return { groupRef: group.groupRef, weight };
    });
    optimizationWeight = approved.reduce((sum, item) => sum + item.weight, 0);
    if (Math.abs(optimizationWeight - 21) > 1e-12 || !isDeepStrictEqual(weights, approved)) {
      throw new UnifiedTrainDataError("Rust pinned-call v2 requires the original weights migrated by observed stage");
    }
    optimizationGroupWeights = approved;
    groups = competing.map((group, index) => ({ ...group, weight: approved[index]!.weight }));
  } else if (pinnedBalanced) {
    const { baseFitConfigPath, weights } = config.rustPinnedShapeBalance!;
    const base = JSON.parse(await readFile(resolve(baseFitConfigPath), "utf8")) as UnifiedRunnerConfig;
    const baseCorpus = requireUnifiedCorpus(base);
    const report = JSON.parse(await readFile(resolve(base.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
    const predecessorVersion = pinnedRefined ? RUST_PINNED_CALL_BALANCED_VERSION : RUST_PINNED_CALL_TRAINED_VERSION;
    if (base.command !== "train" || base.phase !== config.phase || base.encoderVersion !== config.encoderVersion
      || base.training?.version !== predecessorVersion || base.warmStart !== undefined
      || !isDeepStrictEqual(base.training, { ...config.training, version: predecessorVersion })
      || !isDeepStrictEqual(base.route, config.route) || !isDeepStrictEqual(base.dataGate, config.dataGate)
      || !isDeepStrictEqual(baseCorpus, { ...corpus, packagePath: baseCorpus.packagePath })
      || resolve(base.outputDir) === resolve(config.outputDir) || resolve(baseCorpus.packagePath) === resolve(corpus.packagePath)
      || report.status !== "completed" || report.optimizerSteps !== 320 || report.counts?.trainableGroups !== 32
      || report.counts.studentRows !== 81 || observedGroups.length !== 32 || competing.length !== 32) {
      throw new UnifiedTrainDataError("Rust pinned-call shape balance must retain the exact completed predecessor and observations");
    }
    if (pinnedRefined) {
      const firstPath = base.rustPinnedShapeBalance?.baseFitConfigPath;
      if (!firstPath || Math.abs((report.counts.optimizationWeight ?? 0) - 17) > 1e-12
        || !isDeepStrictEqual(report.counts.optimizationGroupWeights, base.rustPinnedShapeBalance?.weights)) {
        throw new UnifiedTrainDataError("Rust pinned-call refined balance requires the completed 17-weight fit");
      }
      const first = JSON.parse(await readFile(resolve(firstPath), "utf8")) as UnifiedRunnerConfig;
      const firstCorpus = requireUnifiedCorpus(first);
      const original = JSON.parse(await readFile(resolve(first.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
      if (first.training?.version !== RUST_PINNED_CALL_TRAINED_VERSION || first.command !== "train" || first.phase !== base.phase
        || first.encoderVersion !== base.encoderVersion || !isDeepStrictEqual(first.dataGate, base.dataGate)
        || !isDeepStrictEqual(firstCorpus, { ...baseCorpus, packagePath: firstCorpus.packagePath })
        || resolve(first.outputDir) === resolve(config.outputDir) || resolve(firstCorpus.packagePath) === resolve(corpus.packagePath)
        || original.status !== "completed" || original.optimizerSteps !== 320 || original.counts?.studentRows !== 81
        || original.counts.trainableGroups !== 32) {
        throw new UnifiedTrainDataError("Rust pinned-call refined balance must retain both original fit receipts and all observations");
      }
    }
    const shapes = new Map<string, number>();
    const keys = competing.map(group => {
      const key = JSON.stringify(group.candidates.map(candidate => JSON.stringify([
        candidate.input, group.allowedCandidateRefs.includes(candidate.candidateRef),
      ])).sort());
      shapes.set(key, (shapes.get(key) ?? 0) + 1);
      return key;
    });
    const approved = competing.map((group, index) => {
      const gold = group.candidates.find(candidate => group.allowedCandidateRefs.includes(candidate.candidateRef))!;
      const total = gold.input[8] === 1 ? (gold.optionSemantics === "DEFER" ? (pinnedRefined ? 3.5 : 3) : (pinnedRefined ? 2.25 : 2))
        : gold.optionSemantics === "judge=imported" ? (pinnedRefined ? 4 : 3) : pinnedRefined && gold.input[10] === 1 ? 1.5 : 1;
      return { groupRef: group.groupRef, weight: total / shapes.get(keys[index]!)! };
    });
    optimizationWeight = approved.reduce((sum, item) => sum + item.weight, 0);
    if (shapes.size !== 11 || Math.abs(optimizationWeight - (pinnedRefined ? 21 : 17)) > 1e-12 || !isDeepStrictEqual(weights, approved)) {
      throw new UnifiedTrainDataError("Rust pinned-call shape weights differ from the approved exact composition groups");
    }
    optimizationGroupWeights = approved;
    groups = competing.map((group, index) => ({ ...group, weight: approved[index]!.weight }));
  }
  if (sinkOrdinal) {
    const { baseFitConfigPath, weights } = config.rustSinkOrdinalBalance!;
    const base = JSON.parse(await readFile(resolve(baseFitConfigPath), "utf8")) as UnifiedRunnerConfig;
    const baseCorpus = requireUnifiedCorpus(base);
    const report = JSON.parse(await readFile(resolve(base.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
    if (base.command !== "train" || base.phase !== config.phase || base.encoderVersion !== config.encoderVersion
      || base.training?.version !== RUST_VALUE_SINK_TRAINED_VERSION || base.warmStart !== undefined
      || !isDeepStrictEqual(base.training, { ...config.training, version: RUST_VALUE_SINK_TRAINED_VERSION })
      || !isDeepStrictEqual(base.route, config.route) || !isDeepStrictEqual(base.dataGate, config.dataGate)
      || !isDeepStrictEqual(baseCorpus, { ...corpus, packagePath: baseCorpus.packagePath })
      || report.status !== "completed" || report.optimizerSteps !== 320 || report.counts?.studentGroups !== 68
      || report.counts.trainableGroups !== 67 || report.counts.studentRows !== 186
      || observedGroups.length !== 68 || competing.length !== 67) {
      throw new UnifiedTrainDataError("Rust sink ordinal balance must retain the exact completed predecessor recipe and observations");
    }
    const approved = [
      { groupRef: "nested-init-sibling-exit|772bac3d-29b0-4191-85d9-60fa9c580399|772bac3d-29b0-4191-85d9-60fa9c580399:sink:1|772bac3d-29b0-4191-85d9-60fa9c580399:sink:1",
        weight: 4 },
      { groupRef: "staged-assignment-aggregate|ab45c757-96f4-4195-af6c-c36fe94e93a2|ab45c757-96f4-4195-af6c-c36fe94e93a2:sink:1|ab45c757-96f4-4195-af6c-c36fe94e93a2:sink:1",
        weight: 2 },
    ];
    if (!isDeepStrictEqual(weights, approved)) {
      throw new UnifiedTrainDataError("Rust sink ordinal balance requires exactly the two admitted first-read groups and their weights");
    }
    const weighted = new Map(approved.map(({ groupRef, weight }) => [groupRef, weight]));
    if (competing.filter(group => weighted.has(group.groupRef)).length !== weighted.size) {
      throw new UnifiedTrainDataError("Rust sink ordinal balance groups are missing from the competitive corpus");
    }
    groups = competing.map(group => weighted.has(group.groupRef) ? { ...group, weight: weighted.get(group.groupRef)! } : group);
    optimizationWeight = groups.reduce((sum, group) => sum + (group.weight ?? 1), 0);
    optimizationGroupWeights = approved;
  }
  if (balanced) {
    const configured = config.rustDeclarationPositiveGroupIds;
    const approved = competing.filter(group => !parentGroups?.has(group.groupRef)
      && group.candidates.some(candidate => candidate.optionSemantics === "judge=true"
        && group.allowedCandidateRefs.includes(candidate.candidateRef))).map(group => group.groupRef).sort();
    let weightedIds = approved;
    if (headerContrast) {
      const prior = JSON.parse(await readFile(resolve(config.rustDeclarationBalanceParentConfigPath!), "utf8")) as UnifiedRunnerConfig;
      if (prior.training?.version !== RUST_DECLARATION_BALANCED_VERSION || prior.encoderVersion !== config.encoderVersion
        || prior.warmStart?.sourcePackagePath !== config.warmStart?.sourcePackagePath
        || prior.training.maxEpochs !== config.training?.maxEpochs || prior.training.learningRate !== config.training?.learningRate
        || prior.training.seed !== config.training?.seed || !Array.isArray(prior.rustDeclarationPositiveGroupIds)) {
        throw new UnifiedTrainDataError("Rust declaration header contrast requires the previous fixed recipe and frozen donor");
      }
      const priorCorpus = requireUnifiedCorpus(prior);
      const [priorStudent, priorLabels, priorReport] = await Promise.all([
        loadStudentRowsFile(resolve(priorCorpus.studentRowsPath), { checkGroupMetadata: true }),
        loadSupervisionRowsFile(resolve(priorCorpus.supervisionRowsPath)),
        readFile(resolve(prior.outputDir, "run-report.json"), "utf8").then(text => JSON.parse(text) as UnifiedRunnerReport),
      ]);
      const currentGroups = new Map(student.map(group => [group.group_id, group]));
      if (priorReport.status !== "completed" || priorReport.counts?.studentGroups !== priorStudent.length
        || priorReport.counts.supervisionRows !== priorLabels.length || priorReport.counts.optimizationWeight !== 40
        || priorReport.paths.studentRowsPath !== priorCorpus.studentRowsPath
        || priorReport.paths.supervisionRowsPath !== priorCorpus.supervisionRowsPath
        || priorStudent.some(group => !isDeepStrictEqual(currentGroups.get(group.group_id), group))
        || priorLabels.some(label => !isDeepStrictEqual(labels.get(label.group_id), label))) {
        throw new UnifiedTrainDataError("Rust declaration header contrast must preserve the previous groups and supervision");
      }
      weightedIds = [...prior.rustDeclarationPositiveGroupIds].sort();
    }
    if (!Array.isArray(configured) || weightedIds.length !== 2 || new Set(weightedIds).size !== 2
      || !weightedIds.every(id => approved.includes(id))
      || !isDeepStrictEqual([...configured].sort(), weightedIds)) {
      throw new UnifiedTrainDataError("Rust declaration balance requires both admitted positive competition groups exactly once");
    }
    groups = competing.map(group => weightedIds.includes(group.groupRef) ? { ...group, weight: 2 } : group);
    optimizationWeight = groups.reduce((sum, group) => sum + (group.weight ?? 1), 0);
  }
  if ((retainsRustSource || rustDoc) && replay?.inheritedWeights) {
    const weighted = new Map(replay.inheritedWeights.map(id => [id, 2]));
    if (!competing.every(group => !weighted.has(group.groupRef) || parentGroups?.has(group.groupRef))
      || competing.filter(group => weighted.has(group.groupRef)).length !== weighted.size) {
      throw new UnifiedTrainDataError("Rust retained-source training requires all inherited weighted competition groups");
    }
    if (rustInnerDocBalanced) {
      const combinedDocs = competing.filter(group => !parentGroups?.has(group.groupRef)
        && group.candidates.some(candidate => candidate.optionSemantics === "judge=true"
          && group.allowedCandidateRefs.includes(candidate.candidateRef)
          && [14, 15, 23].every(slot => candidate.input[slot] === 0.5)));
      const refs = combinedDocs.map(group => group.groupRef);
      if (refs.length !== 1 || !isDeepStrictEqual(config.rustDeclarationPositiveGroupIds, refs)) {
        throw new UnifiedTrainDataError("Rust inner documentation balance requires the one supervised combined-documentation group");
      }
      weighted.set(refs[0]!, 8);
    }
    if (rustCallReweighted) {
      const first = JSON.parse(await readFile(resolve(config.rustCallFirstFitConfigPath!), "utf8")) as UnifiedRunnerConfig;
      const firstCorpus = requireUnifiedCorpus(first);
      const firstReport = JSON.parse(await readFile(resolve(first.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
      const predecessor = rustCallPaired ? RUST_CALL_RELATION_LEXICAL_TRAINED_VERSION : RUST_CALL_RELATION_TRAINED_VERSION;
      if (first.command !== "warmstart" || first.encoderVersion !== config.encoderVersion || first.phase !== config.phase
        || first.training?.version !== predecessor
        || !isDeepStrictEqual(config.warmStart, first.warmStart) || !isDeepStrictEqual(config.dataGate, first.dataGate)
        || !isDeepStrictEqual({ ...config.training, version: first.training.version }, first.training)
        || !isDeepStrictEqual({ ...corpus, packagePath: firstCorpus.packagePath }, firstCorpus)
        || firstReport.status !== "completed" || firstReport.optimizerSteps !== 320
        || firstReport.counts?.studentGroups !== 99 || firstReport.counts.optimizationWeight !== 82
        || firstReport.paths.studentRowsPath !== firstCorpus.studentRowsPath
        || firstReport.paths.supervisionRowsPath !== firstCorpus.supervisionRowsPath
        || firstReport.paths.packagePath !== firstCorpus.packagePath) {
        throw new UnifiedTrainDataError("Rust call balance must retain the exact completed predecessor recipe and data");
      }
      const shadows = competing.filter(group => !parentGroups?.has(group.groupRef)
        && group.candidates.some(candidate => candidate.optionSemantics === "judge=false"
          && group.allowedCandidateRefs.includes(candidate.candidateRef)
          && (candidate.input[23]! > 0 || candidate.input[31]! > 0))).map(group => group.groupRef).sort();
      const configured = config.rustCallShadowGroupIds!;
      if (shadows.length !== 3 || !isDeepStrictEqual([...configured].sort(), shadows)) {
        throw new UnifiedTrainDataError("Rust call balance requires exactly the three admitted shadow counterproof groups");
      }
      for (const group of shadows) weighted.set(group, rustCallPaired ? 4 : 2);
      if (rustCallPaired) {
        const rustParents = new Set(student.filter(group => group.language === "rust" && parentGroups?.has(group.group_id))
          .map(group => group.group_id));
        const unknowns = competing.filter(group => rustParents.has(group.groupRef) && !weighted.has(group.groupRef)
          && group.candidates.some(candidate => candidate.candidateKind === "relation"
            && candidate.optionSemantics === "judge=unknown" && group.allowedCandidateRefs.includes(candidate.candidateRef)))
          .map(group => group.groupRef).sort();
        if (unknowns.length !== 7 || !isDeepStrictEqual([...config.rustCallParentUnknownGroupIds!].sort(), unknowns)) {
          throw new UnifiedTrainDataError("Rust call pair balance requires exactly the seven qualified Rust parent unknown groups");
        }
        for (const group of unknowns) weighted.set(group, 4);
      }
    }
    if (moduleBalanced) {
      const intake = config.rustModuleTerminalBalance!;
      const base = JSON.parse(await readFile(resolve(intake.baseFitConfigPath), "utf8")) as UnifiedRunnerConfig;
      const baseCorpus = requireUnifiedCorpus(base);
      const prior = JSON.parse(await readFile(resolve(base.outputDir, "run-report.json"), "utf8")) as UnifiedRunnerReport;
      if (base.command !== "warmstart" || base.encoderVersion !== config.encoderVersion || base.phase !== config.phase
        || base.training?.version !== RUST_MODULE_LAYOUT_TRAINED_VERSION || !isDeepStrictEqual(base.warmStart, config.warmStart)
        || !isDeepStrictEqual(base.dataGate, config.dataGate)
        || !isDeepStrictEqual(base.training, { ...config.training, version: base.training.version })
        || !isDeepStrictEqual(baseCorpus, { ...corpus, packagePath: baseCorpus.packagePath })
        || prior.status !== "completed" || prior.optimizerSteps !== base.training.maxEpochs
        || prior.counts?.studentGroups !== 90 || prior.counts.optimizationWeight !== 85
        || prior.paths.studentRowsPath !== baseCorpus.studentRowsPath || prior.paths.supervisionRowsPath !== baseCorpus.supervisionRowsPath) {
        throw new UnifiedTrainDataError("Rust module terminal balance must preserve the completed first recipe and observations");
      }
      const terminal = competing.filter(group => !parentGroups?.has(group.groupRef) && group.candidates.every(candidate => candidate.input[10] === 1));
      const deferred = terminal.filter(group => group.candidates.some(candidate => candidate.optionSemantics === "DEFER"
        && group.allowedCandidateRefs.includes(candidate.candidateRef))).map(group => group.groupRef).sort();
      const complete = terminal.filter(group => !deferred.includes(group.groupRef)).map(group => group.groupRef).sort();
      if (deferred.length !== 4 || complete.length !== 4 || !isDeepStrictEqual([...intake.deferGroupIds].sort(), deferred)
        || !isDeepStrictEqual([...intake.completeGroupIds].sort(), complete)) {
        throw new UnifiedTrainDataError("Rust module terminal balance requires exactly the eight admitted terminal groups");
      }
      for (const group of complete) weighted.set(group, 4);
      for (const group of deferred) weighted.set(group, 3);
    }
    groups = competing.map(group => weighted.has(group.groupRef) ? { ...group, weight: weighted.get(group.groupRef)! } : group);
    optimizationWeight = groups.reduce((sum, group) => sum + (group.weight ?? 1), 0);
  }
  try {
    if (literalSearch) validateLiteralSearchTrainGroups(groups, searchVersion);
  } catch (error) {
    throw new UnifiedTrainDataError(error instanceof Error ? error.message : String(error));
  }
  return { student, supervision, rows, groups,
    optimizationWeight, optimizationGroupWeights,
    singletonGroupsExcluded: excludeSingletons ? observedGroups.length - groups.length : undefined };
}

async function writeJsonlAtomic(targetPath: string, rows: readonly unknown[]): Promise<string> {
  const text = rows.length === 0
    ? ""
    : `${rows.map(row => JSON.stringify(row)).join("\n")}\n`;
  return writeAtomicText(targetPath, text);
}

function buildUnifiedTrainConfig(config: UnifiedRunnerConfig): UnifiedTrainConfig {
  const training = requireUnifiedTraining(config);
  const corpus = requireUnifiedCorpus(config);
  const literalSearch = isLiteralSearchEncoder(config.encoderVersion);
  return {
    schema: UNIFIED_TRAIN_CONFIG_SCHEMA,
    route: config.route,
    inputSchema: "nnanything.unified-step.v1",
    encoderVersion: config.encoderVersion,
    architecture: { input: 64, hidden: [64, 64], output: 1 },
    optimizer: training.optimizer,
    learningRate: training.learningRate,
    maxEpochs: training.maxEpochs,
    seed: training.seed,
    init: training.init,
    ...(training.ceilingAmendment === undefined
      ? {}
      : { ceilingAmendment: training.ceilingAmendment }),
    resources: {
      thresholdsRef: resolve(config.dataGate.thresholdsPath),
      thresholdsSchema: literalSearch
        ? LITERAL_SEARCH_RESOURCES.thresholds.schema : "nnanything.feature-thresholds.v1",
      missingModeTableRef: resolve(corpus.missingModeTablePath),
      missingModeSchema: literalSearch
        ? LITERAL_SEARCH_RESOURCES.missingModeTable.schema : "nnanything.unified.missing-mode.v1",
      ...(corpus.slotMapPath === undefined ? {} : { slotMapRef: resolve(corpus.slotMapPath) }),
    },
    modelId: training.modelId,
    version: training.version,
  };
}

function unifiedCheckpointPath(config: UnifiedRunnerConfig): string {
  const corpus = requireUnifiedCorpus(config);
  const explicit = config.training?.checkpointPath;
  if (explicit !== undefined) return resolve(explicit);
  return `${resolve(corpus.packagePath)}.checkpoint.json`;
}

function unifiedRunnerCeilingAmendmentError(
  command: StandardRunnerCommand,
  training: UnifiedRunnerTrainingConfig | undefined,
): string | null {
  const amendment = training?.ceilingAmendment;
  if (amendment === undefined) return null;
  if (command !== "resume") {
    return "training.ceilingAmendment is only valid for command=resume";
  }
  if (
    amendment === null
    || typeof amendment !== "object"
    || Array.isArray(amendment)
  ) {
    return "training.ceilingAmendment must be an object";
  }
  const keys = Object.keys(amendment);
  if (
    keys.length !== 2
    || !keys.includes("previousMaxEpochs")
    || !keys.includes("amendedMaxEpochs")
  ) {
    return "training.ceilingAmendment must have exactly previousMaxEpochs and amendedMaxEpochs";
  }
  if (
    !Number.isInteger(amendment.previousMaxEpochs)
    || amendment.previousMaxEpochs <= 0
  ) {
    return "training.ceilingAmendment.previousMaxEpochs must be a positive integer";
  }
  if (
    !Number.isInteger(amendment.amendedMaxEpochs)
    || amendment.amendedMaxEpochs <= 0
  ) {
    return "training.ceilingAmendment.amendedMaxEpochs must be a positive integer";
  }
  if (amendment.amendedMaxEpochs <= amendment.previousMaxEpochs) {
    return "training.ceilingAmendment.amendedMaxEpochs must exceed previousMaxEpochs";
  }
  return null;
}

type WarmStartFailureCode =
  | "WARMSTART_SOURCE_INVALID"
  | "WARMSTART_SOURCE_INCOMPATIBLE"
  | "WARMSTART_PATH_CONFLICT";

class WarmStartRunnerError extends Error {
  readonly code: WarmStartFailureCode;
  readonly cause: unknown;

  constructor(code: WarmStartFailureCode, message: string, cause?: unknown) {
    super(message);
    this.name = "WarmStartRunnerError";
    this.code = code;
    this.cause = cause;
  }
}

function describeErrorCause(cause: unknown): string {
  if (cause instanceof Error) {
    const code = (cause as Error & { readonly code?: unknown }).code;
    const codeSuffix = typeof code === "string" ? ` [${code}]` : "";
    return `${cause.name}${codeSuffix}: ${cause.message}`;
  }
  return String(cause);
}

function unifiedRunnerWarmStartConfigError(
  command: StandardRunnerCommand,
  config: UnifiedRunnerConfig,
): string | null {
  const warmStart = config.warmStart;
  if (command === "warmstart") {
    if (config.phase !== "posttraining") {
      return "command=warmstart requires phase=posttraining";
    }
    if (warmStart === undefined) {
      return "command=warmstart requires config.warmStart";
    }
  } else if (warmStart !== undefined) {
    return "config.warmStart is only valid for command=warmstart";
  }
  if (warmStart === undefined) return null;
  if (!isRecord(warmStart)) {
    return "config.warmStart must be an object";
  }
  const keys = Object.keys(warmStart);
  if (keys.length !== 1 || keys[0] !== "sourcePackagePath") {
    return "config.warmStart must have exactly sourcePackagePath";
  }
  if (
    typeof warmStart.sourcePackagePath !== "string"
    || warmStart.sourcePackagePath.length === 0
  ) {
    return "config.warmStart.sourcePackagePath must be a non-empty string";
  }
  return null;
}

function assertWarmStartPathsDistinct(
  sourcePackagePath: string,
  targetPackagePath: string,
  targetCheckpointPath: string,
): void {
  const pairs = [
    ["source package", sourcePackagePath, "target package", targetPackagePath],
    ["source package", sourcePackagePath, "target checkpoint", targetCheckpointPath],
    ["target package", targetPackagePath, "target checkpoint", targetCheckpointPath],
  ] as const;
  for (const [leftLabel, leftPath, rightLabel, rightPath] of pairs) {
    if (leftPath === rightPath) {
      throw new WarmStartRunnerError(
        "WARMSTART_PATH_CONFLICT",
        `${leftLabel} and ${rightLabel} resolve to the same path: ${leftPath}; `
        + `sourcePackagePath=${sourcePackagePath} `
        + `targetPackagePath=${targetPackagePath} `
        + `targetCheckpointPath=${targetCheckpointPath}`,
      );
    }
  }
}

function assertWarmStartCompatible(
  source: UnifiedModelPackageResource,
  config: UnifiedRunnerConfig,
  trainConfig: UnifiedTrainConfig,
): void {
  const mismatches: string[] = [];
  if (config.encoderVersion === VALUE_FLOW_SINGLE_SOURCE_ENCODER_VERSION
    && source.package.modelId !== VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID) {
    mismatches.push("single-source value-flow requires a matching initializer model identity");
  }
  if (isValueFlowLocalParameterEncoder(config.encoderVersion)
    && source.package.modelId !== valueFlowBranchModelId(config.encoderVersion)) {
    mismatches.push("local parameter value-flow requires a matching initializer model identity");
  }
  if (config.encoderVersion === VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION
    && source.package.modelId !== VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID) {
    mismatches.push("property origin fitting requires a matching initializer model identity");
  }
  if (config.encoderVersion === VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION
    && source.package.modelId !== VALUE_FLOW_RETURN_ORIGIN_EXPERIMENT_ID) {
    mismatches.push("return origin fitting requires a matching initializer model identity");
  }
  if (config.encoderVersion === NAMED_DECLARATION_ENCODER_VERSION && source.package.modelId !== NAMED_DECLARATION_MODEL_ID) {
    mismatches.push("named declaration fitting requires a matching initializer model identity");
  }
  if (config.encoderVersion === NAMED_REEXPORT_ENCODER_VERSION && source.package.modelId !== NAMED_REEXPORT_MODEL_ID) {
    mismatches.push("named re-export fitting requires a matching initializer model identity");
  }
  if (config.encoderVersion === PYTHON_SYMBOL_ENCODER_VERSION
    && (source.package.modelId !== PYTHON_SYMBOL_MODEL_ID || source.package.version !== PYTHON_SYMBOL_FROZEN_VERSION)) {
    mismatches.push("Python symbol fitting requires the dedicated frozen initializer");
  }
  if (config.encoderVersion === PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION
    && (source.package.modelId !== PYTHON_SYMBOL_CONTEXT_MODEL_ID || source.package.version !== PYTHON_SYMBOL_CONTEXT_FROZEN_VERSION)) {
    mismatches.push("Python contextual symbol fitting requires the dedicated frozen initializer");
  }
  if (config.encoderVersion === PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION
    && (source.package.modelId !== PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID || source.package.version !== PYTHON_STATIC_ALIAS_CONTEXT_FROZEN_VERSION)) {
    mismatches.push("Python static alias fitting requires the dedicated frozen initializer");
  }
  if (
    source.package.route.domain !== config.route.domain
    || source.package.route.decisionKind !== config.route.decisionKind
  ) {
    mismatches.push(
      `route source=${JSON.stringify(source.package.route)} target=${JSON.stringify(config.route)}`,
    );
  }
  if (source.package.inputSchema !== trainConfig.inputSchema) {
    mismatches.push(
      `inputSchema source=${source.package.inputSchema} target=${trainConfig.inputSchema}`,
    );
  }
  if (source.package.encoderVersion !== trainConfig.encoderVersion) {
    mismatches.push(
      `encoderVersion source=${source.package.encoderVersion} target=${trainConfig.encoderVersion}`,
    );
  }
  const sourceArchitecture = source.package.architecture;
  const targetArchitecture = {
    input: trainConfig.architecture.input,
    hidden: trainConfig.architecture.hidden,
    output: trainConfig.architecture.output,
    activation: "relu" as const,
  };
  if (
    sourceArchitecture.input !== targetArchitecture.input
    || sourceArchitecture.hidden.length !== targetArchitecture.hidden.length
    || sourceArchitecture.hidden[0] !== targetArchitecture.hidden[0]
    || sourceArchitecture.hidden[1] !== targetArchitecture.hidden[1]
    || sourceArchitecture.output !== targetArchitecture.output
    || sourceArchitecture.activation !== targetArchitecture.activation
  ) {
    mismatches.push(
      `architecture source=${JSON.stringify(sourceArchitecture)} `
      + `target=${JSON.stringify(targetArchitecture)}`,
    );
  }
  if (
    source.package.resources.thresholdsSchema
    !== trainConfig.resources.thresholdsSchema
  ) {
    mismatches.push(
      `thresholdsSchema source=${source.package.resources.thresholdsSchema} `
      + `target=${trainConfig.resources.thresholdsSchema}`,
    );
  }
  if (
    source.package.resources.missingModeSchema
    !== trainConfig.resources.missingModeSchema
  ) {
    mismatches.push(
      `missingModeSchema source=${source.package.resources.missingModeSchema} `
      + `target=${trainConfig.resources.missingModeSchema}`,
    );
  }
  const targetSlotMapPath = trainConfig.resources.slotMapRef === undefined
    ? null
    : resolve(trainConfig.resources.slotMapRef);
  if (source.resolvedResources.slotMapPath !== targetSlotMapPath) {
    mismatches.push(
      `slotMap source=${String(source.resolvedResources.slotMapPath)} `
      + `target=${String(targetSlotMapPath)}`,
    );
  }
  if (
    source.resolvedResources.thresholdsPath
    !== resolve(trainConfig.resources.thresholdsRef)
  ) {
    mismatches.push(
      `thresholds resolved source=${source.resolvedResources.thresholdsPath} `
      + `target=${resolve(trainConfig.resources.thresholdsRef)}`,
    );
  }
  if (
    source.resolvedResources.missingModeTablePath
    !== resolve(trainConfig.resources.missingModeTableRef)
  ) {
    mismatches.push(
      `missingModeTable resolved source=${source.resolvedResources.missingModeTablePath} `
      + `target=${resolve(trainConfig.resources.missingModeTableRef)}`,
    );
  }
  if (mismatches.length > 0) {
    throw new WarmStartRunnerError(
      "WARMSTART_SOURCE_INCOMPATIBLE",
      `warm start source package ${source.packagePath} is incompatible: `
      + `${mismatches.join("; ")}`,
    );
  }
}

function findNonFiniteUnifiedInput(
  groups: readonly {
    readonly groupRef: string;
    readonly candidates: readonly {
      readonly candidateRef: string;
      readonly input: readonly number[];
    }[];
  }[],
): string | null {
  for (const group of groups) {
    for (const candidate of group.candidates) {
      for (let slotIndex = 0; slotIndex < candidate.input.length; slotIndex += 1) {
        if (!Number.isFinite(candidate.input[slotIndex])) {
          return `${group.groupRef}/${candidate.candidateRef} input[${slotIndex}] is not finite`;
        }
      }
    }
  }
  return null;
}

function nonFiniteUnifiedTrainReport(
  groupCount: number,
  message: string,
): UnifiedTrainReport {
  return {
    schema: "nnanything.unified.train-report.v1",
    status: "failed",
    stopReason: "non_finite",
    completedEpochs: 0,
    initialLoss: null,
    finalLoss: null,
    lastDecileMeanAbsDelta: null,
    monotonicViolations: 0,
    firstMonotonicViolationEpoch: null,
    groupCount,
    epochs: [],
    violations: [message],
  };
}

function compareUnifiedTensors(
  expected: UnifiedModelPackage["tensors"],
  actual: UnifiedModelPackage["tensors"],
): boolean {
  for (const key of ["W1", "b1", "W2", "b2", "W3", "b3"] as const) {
    const left = expected[key];
    const right = actual[key];
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return false;
    }
  }
  return true;
}

async function verifyUnifiedPackageReloadInNewProcess(
  packagePath: string,
  expected: UnifiedModelPackage,
): Promise<UnifiedPackageReloadReceipt> {
  const resolvedPackagePath = resolve(packagePath);
  const loaderUrl = new URL("./unified-model-package.js", import.meta.url).href;
  const script = `
import { loadUnifiedModelPackageFromFile } from ${JSON.stringify(loaderUrl)};
const loaded = await loadUnifiedModelPackageFromFile(${JSON.stringify(resolvedPackagePath)});
process.stdout.write(JSON.stringify({
  modelId: loaded.package.modelId,
  version: loaded.package.version,
  tensors: loaded.package.tensors,
  thresholdsPath: loaded.resolvedResources.thresholdsPath,
  missingModeTablePath: loaded.resolvedResources.missingModeTablePath,
  slotMapPath: loaded.resolvedResources.slotMapPath
}));
`;
  const { stdout } = await execFileAsync(process.execPath, [
    "--input-type=module",
    "-e",
    script,
  ], { maxBuffer: 16 * 1024 * 1024 });
  const loaded = JSON.parse(String(stdout)) as {
    readonly modelId: string;
    readonly version: string;
    readonly tensors: UnifiedModelPackage["tensors"];
    readonly thresholdsPath: string;
    readonly missingModeTablePath: string;
    readonly slotMapPath: string | null;
  };
  const tensorsMatch = compareUnifiedTensors(expected.tensors, loaded.tensors);
  if (!tensorsMatch) {
    throw new UnifiedTrainDataError("new-process package reload tensors differ from the saved package");
  }
  return {
    packagePath: resolvedPackagePath,
    modelId: loaded.modelId,
    version: loaded.version,
    tensorsMatch,
    thresholdsPath: loaded.thresholdsPath,
    missingModeTablePath: loaded.missingModeTablePath,
    slotMapPath: loaded.slotMapPath,
  };
}

async function verifyUnifiedCheckpointReloadInNewProcess(
  checkpointPath: string,
  expected: UnifiedTrainingCheckpoint,
): Promise<UnifiedCheckpointReloadReceipt> {
  const resolvedCheckpointPath = resolve(checkpointPath);
  const loaderUrl = new URL("./unified-training-checkpoint.js", import.meta.url).href;
  const script = `
import { loadUnifiedTrainingCheckpointFromFile } from ${JSON.stringify(loaderUrl)};
const loaded = await loadUnifiedTrainingCheckpointFromFile(${JSON.stringify(resolvedCheckpointPath)});
process.stdout.write(JSON.stringify({
  completedEpochs: loaded.completedEpochs,
  epochRecordCount: loaded.epochRecords.length,
  tensors: loaded.tensors
}));
`;
  const { stdout } = await execFileAsync(process.execPath, [
    "--input-type=module",
    "-e",
    script,
  ], { maxBuffer: 16 * 1024 * 1024 });
  const loaded = JSON.parse(String(stdout)) as {
    readonly completedEpochs: number;
    readonly epochRecordCount: number;
    readonly tensors: UnifiedTrainingCheckpoint["tensors"];
  };
  const tensorsMatch = compareUnifiedTensors(expected.tensors, loaded.tensors);
  if (
    !tensorsMatch
    || loaded.completedEpochs !== expected.completedEpochs
    || loaded.epochRecordCount !== expected.epochRecords.length
  ) {
    throw new UnifiedTrainDataError(
      "new-process training checkpoint reload differs from the saved checkpoint",
    );
  }
  return {
    checkpointPath: resolvedCheckpointPath,
    completedEpochs: loaded.completedEpochs,
    epochRecordCount: loaded.epochRecordCount,
    tensorsMatch,
  };
}

async function writeUnifiedRunnerReport(
  outputDir: string,
  report: UnifiedRunnerReport,
): Promise<{ readonly reportJsonPath: string; readonly reportMdPath: string }> {
  const jsonContent = `${JSON.stringify(report, null, 2)}\n`;
  const lines = [
    `# Unified Runner Report (${report.runId})`,
    "",
    `- Command: \`${report.command}\``,
    `- Route: \`${report.route.domain}/${report.route.decisionKind}\``,
    `- Phase: \`${report.phase}\``,
    `- Status: \`${report.status}\``,
    `- Data Gate Status: \`${report.dataGate?.status ?? "not_run"}\``,
    `- Candidate State: \`${report.candidateState.calibration}/${report.candidateState.adoption}\``,
  ];
  if (report.counts !== null) {
    lines.push(
      `- Student Groups: \`${report.counts.studentGroups}\``,
      `- Student Rows: \`${report.counts.studentRows}\``,
      `- Supervision Rows: \`${report.counts.supervisionRows}\``,
      `- Label Missing Excluded: \`${report.counts.labelMissingExcluded}\``,
      `- Trainable Groups: \`${report.counts.trainableGroups}\``,
      `- Learned Rows: \`${report.counts.learnedRows}\``,
    );
  }
  if (report.counts?.singletonGroupsExcluded !== undefined) {
    lines.push("- Singleton Groups Excluded from Optimization: `" + report.counts.singletonGroupsExcluded + "`");
  }
  if (report.counts?.optimizationWeight !== undefined) {
    lines.push(`- Optimization Weight: \`${report.counts.optimizationWeight}\``);
  }
  lines.push(
    "",
    "## Timings (Monotonic Seconds)",
    "",
    `- thisRun.totalWallSeconds: \`${report.thisRun.totalWallSeconds.toFixed(6)}\``,
    `- thisRun.loadSeconds: \`${report.thisRun.loadSeconds.toFixed(6)}\``,
    `- thisRun.dataValidationSeconds: \`${report.thisRun.dataValidationSeconds === null ? "unavailable (null)" : report.thisRun.dataValidationSeconds.toFixed(6)}\``,
    `- thisRun.optimizationSeconds: \`${report.thisRun.optimizationSeconds === null ? "unavailable (null)" : report.thisRun.optimizationSeconds.toFixed(6)}\``,
    `- thisRun.checkpointIoSecs.totalSeconds: \`${report.thisRun.checkpointIoSecs === null ? "unavailable (null)" : report.thisRun.checkpointIoSecs.totalSeconds.toFixed(6)}\``,
    `- thisRun.evaluationSeconds: \`${report.thisRun.evaluationSeconds === null ? "unavailable (null)" : report.thisRun.evaluationSeconds.toFixed(6)}\``,
    `- thisRun.rowsPerSecond: \`${report.thisRun.rowsPerSecond === null ? "unavailable (null)" : report.thisRun.rowsPerSecond.toFixed(4)}\``,
  );
  lines.push(
    "",
    "## This Attempt",
    "",
    `- optimizerSteps attempted: \`${report.thisRun.attemptOptimizerSteps === null ? "unavailable (null)" : report.thisRun.attemptOptimizerSteps}\``,
    `- optimizerSteps completed (finite): \`${report.thisRun.completedOptimizerSteps === null ? "unavailable (null)" : report.thisRun.completedOptimizerSteps}\``,
    `- processedRows attempted: \`${report.thisRun.attemptProcessedRows === null ? "unavailable (null)" : report.thisRun.attemptProcessedRows}\``,
    `- processedRows completed (finite): \`${report.thisRun.completedProcessedRows === null ? "unavailable (null)" : report.thisRun.completedProcessedRows}\``,
    `- committedOptimizerSteps: \`${report.committedOptimizerSteps === null ? "unavailable (null)" : report.committedOptimizerSteps}\``,
    `- committedProcessedRows: \`${report.committedProcessedRows === null ? "unavailable (null)" : report.committedProcessedRows}\``,
  );
  if (report.cumulative !== null) {
    lines.push(
      `- cumulative.optimizerSteps: \`${report.cumulative.optimizerSteps}\``,
      `- cumulative.processedRows: \`${report.cumulative.processedRows}\``,
      `- cumulative.optimizationSeconds: \`${report.cumulative.optimizationSeconds.toFixed(6)}\``,
      `- cumulative.totalWallSeconds: \`${report.cumulative.totalWallSeconds.toFixed(6)}\``,
    );
  }
  if (report.stopReason !== null) {
    lines.push(`- stopReason: \`${report.stopReason}\``);
  }
  if (report.trainReport !== null) {
    lines.push(
      `- Train Stop Reason: \`${report.trainReport.stopReason}\``,
      `- Completed Epochs: \`${report.trainReport.completedEpochs}\``,
      `- Group Count: \`${report.trainReport.groupCount}\``,
    );
  }
  if (report.packageReload !== null) {
    lines.push(`- Package Reload tensorsMatch: \`${String(report.packageReload.tensorsMatch)}\``);
  }
  if (report.checkpointReload !== null) {
    lines.push(
      `- Checkpoint Reload tensorsMatch: \`${String(report.checkpointReload.tensorsMatch)}\``,
      `- Checkpoint Completed Epochs: \`${report.checkpointReload.completedEpochs}\``,
    );
  }
  if (report.resumedFromEpoch !== null) {
    lines.push(`- Resumed From Epoch: \`${report.resumedFromEpoch}\``);
  }
  if (report.error !== null) {
    lines.push("", "## Error", "", "```json", JSON.stringify(report.error, null, 2), "```");
  }
  const markdownContent = `${lines.join("\n")}\n`;
  const paths = await writeUnifiedRunnerReceiptFiles(outputDir, report.runId, jsonContent, markdownContent);
  return { reportJsonPath: paths.perRunJsonPath, reportMdPath: paths.perRunMdPath };
}

function formatMarkdownReport(report: StandardHeadRunReport): string {
  const lines: string[] = [
    `# Standard L2 Runner Report (${report.runId})`,
    "",
    `- Command: \`${report.command}\``,
    `- Head: \`${report.head}\``,
    `- Phase: \`${report.phase}\``,
    `- Status: \`${report.status}\``,
    `- Stop Reason: \`${report.stopReason}\``,
    `- Started At: \`${report.startedAt}\``,
    `- Ended At: \`${report.endedAt}\``,
    "",
    "## Timings (Mutually Exclusive Monotonic Seconds)",
    "",
    `- wallSeconds: \`${report.wallSeconds.toFixed(6)}\``,
    `- validationSeconds (dataValidationSeconds): \`${report.validationSeconds.toFixed(6)}\``,
    `- loadSeconds: \`${report.loadSeconds !== null ? report.loadSeconds.toFixed(6) : "unavailable (null)"}\` (packageLoadSeconds=\`${report.packageLoadSeconds.toFixed(6)}\`, backendLoadSeconds=\`${report.backendLoadSeconds !== null ? report.backendLoadSeconds.toFixed(6) : "unavailable (null)"}\`)`,
    `- optimizationSeconds (pure step compute this invocation): \`${report.optimizationSeconds !== null ? report.optimizationSeconds.toFixed(6) : "unavailable (null)"}\``,
    `- previousOptimizationSeconds: \`${report.previousOptimizationSeconds !== null ? report.previousOptimizationSeconds.toFixed(6) : "unavailable (null)"}\``,
    `- cumulativeOptimizationSeconds: \`${report.cumulativeOptimizationSeconds !== null ? report.cumulativeOptimizationSeconds.toFixed(6) : "unavailable (null)"}\``,
    `- checkpointIOSeconds: \`${report.checkpointIOSeconds !== null ? report.checkpointIOSeconds.toFixed(6) : "unavailable (null)"}\``,
    `- evaluationSeconds: \`${report.evaluationSeconds.toFixed(6)}\``,
    `- otherProcessOverheadSeconds: \`${report.otherProcessOverheadSeconds !== null ? report.otherProcessOverheadSeconds.toFixed(6) : "unavailable (null)"}\``,
    `- timingSemantics: ${report.timingSemantics.optimizationNote}`,
    "",
    "## Steps, Rows & Throughput",
    "",
    `- stepsThisInvocation: \`${report.stepsThisInvocation}\``,
    `- stepsCumulative: \`${report.stepsCumulative}\``,
    `- resumedFromStep: \`${report.resumedFromStep ?? "null"}\``,
    `- lastPersistedStep: \`${report.lastPersistedStep ?? "null"}\``,
    `- budgetSteps: \`${report.budgetSteps}\``,
    `- processedRows: \`${report.processedRows}\` (learned: \`${report.learnedRows}\`, fixed: \`${report.fixedRows}\`, unresolved: \`${report.unresolvedRows}\`)`,
    `- uniqueProjections: original=\`${report.uniqueOriginalProjections}\`, hybrid=\`${report.uniqueHybridProjections}\`, learned=\`${report.uniqueLearnedProjections}\``,
    `- samplesPerSecond: \`${report.samplesPerSecond !== null ? report.samplesPerSecond.toFixed(4) : "null"}\``,
    `- stepsPerSecond: \`${report.stepsPerSecond !== null ? report.stepsPerSecond.toFixed(4) : "null"}\``,
    `- throughputDenominator: \`${report.throughputDenominator ?? "null"}\``,
    "",
    "## Backend & Recipe Boundary",
    "",
    `- computeBackend: \`${report.backend.computeBackend}\``,
    `- device: \`${report.backend.device}\``,
    `- dtype / threads: \`${report.backend.dtype}\` / \`${report.backend.threads}\``,
    `- optimizer: \`${report.backend.optimizer}\``,
    `- recipeNote: ${report.backend.recipeNote}`,
  ];
  if (report.error !== null) {
    lines.push("", "## Error Detail", "", "```json", JSON.stringify(report.error, null, 2), "```");
  }
  if (report.evaluation !== null) {
    const overallAccStr =
      report.evaluation.overallAccuracy !== null
        ? `${(report.evaluation.overallAccuracy * 100).toFixed(2)}%`
        : "not_applicable";
    const fixedAccStr =
      report.evaluation.fixed.accuracy !== null
        ? `${(report.evaluation.fixed.accuracy * 100).toFixed(2)}%`
        : "not_applicable";
    const learnedAccStr =
      report.evaluation.learned.accuracy !== null
        ? `${(report.evaluation.learned.accuracy * 100).toFixed(2)}%`
        : "not_applicable";
    lines.push(
      "",
      "## Evaluation Summary",
      "",
      `- overallBehavior: \`${report.evaluation.overallCorrect}/${report.evaluation.overallDenominator}\` (\`${overallAccStr}\`)`,
      `- fixed: \`${report.evaluation.fixed.correct}/${report.evaluation.fixed.total}\` (status=\`${report.evaluation.fixed.status}\`, accuracy=\`${fixedAccStr}\`)`,
      `- learned: \`${report.evaluation.learned.correct}/${report.evaluation.learned.total}\` (status=\`${report.evaluation.learned.status}\`, accuracy=\`${learnedAccStr}\`, unique=\`${report.evaluation.learned.uniqueProjectionsCorrect}/${report.evaluation.learned.uniqueProjectionsTotal}\`)`,
      `- unresolved retained in denominator: \`${report.evaluation.unresolved.total}\` (\`${report.evaluation.unresolved.status}\`)`,
      `- packageImmutableVerified: \`${report.evaluation.packageImmutableVerified}\``,
    );
  }
  return `${lines.join("\n")}\n`;
}

function timingStatePath(checkpointPath: string): string {
  return `${resolve(checkpointPath)}.timing.json`;
}

async function readCumulativeTimingState(checkpointPath: string | null): Promise<CumulativeTimingState | null> {
  if (checkpointPath === null) return null;
  const path = timingStatePath(checkpointPath);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(await readFile(path, "utf8")) as CumulativeTimingState;
  } catch {
    return null;
  }
}

async function writeCumulativeTimingState(
  checkpointPath: string | null,
  state: CumulativeTimingState,
): Promise<void> {
  if (checkpointPath === null) return;
  await writeAtomicText(timingStatePath(checkpointPath), `${JSON.stringify(state, null, 2)}\n`);
}

function checkFrozenHeadsUnchanged(
  beforePkg: HybridPackageResource["package"],
  afterProfile: HybridPackageResource["profile"],
  trainedHead: L2Head,
): boolean {
  for (const h of L2_HEADS) {
    if (h === trainedHead) continue;
    const beforeParams = beforePkg.heads[h].parameters;
    const afterParams = afterProfile.heads[h].parameters;
    if (beforeParams.length !== afterParams.length) return false;
    for (let i = 0; i < beforeParams.length; i += 1) {
      if (Math.fround(beforeParams[i]!) !== Math.fround(afterParams[i]!)) {
        return false;
      }
    }
  }
  return true;
}

function evaluateValidatedRows(
  hybridResource: HybridPackageResource,
  validation: DataGateValidationResult,
  packageImmutableVerified: boolean,
): EvaluationBreakdown {
  const head = validation.head;
  const fixedErrors: { rowId: string; gold: string; predicted: string }[] = [];
  let fixedCorrect = 0;

  for (const row of validation.fixedRows) {
    const res = hybridResource.inferE({
      goal: { kind: row.family === "read" ? "gcm.read" : "g3.literal-search" },
      features19: row.mlpFeatures19,
      receiptFact: row.receiptFact,
    });
    if (res.label === row.semanticGold) {
      fixedCorrect += 1;
    } else {
      fixedErrors.push({
        rowId: row.sourceRef.originalId,
        gold: row.semanticGold,
        predicted: res.label,
      });
    }
  }

  const learnedErrors: {
    rowId: string;
    gold: string;
    predicted: string;
    logits: readonly number[];
  }[] = [];
  let learnedCorrect = 0;
  const uniqueMap = new Map<string, boolean>();

  for (const row of validation.learnedRows) {
    const pred =
      head === "E"
        ? hybridResource.inferE({
            goal: { kind: row.family === "read" ? "gcm.read" : "g3.literal-search" },
            features19: row.mlpFeatures19,
            receiptFact: row.receiptFact,
          })
        : hybridResource.inferHead(head, row.mlpFeatures19);
    const isCorrect = pred.label === row.semanticGold;
    const uKey = `${row.mlpFeatures19.map(v => `${Math.fround(v)}`).join(",")}|${row.semanticGold}`;
    if (!uniqueMap.has(uKey)) {
      uniqueMap.set(uKey, isCorrect);
    } else if (!isCorrect) {
      uniqueMap.set(uKey, false);
    }
    if (isCorrect) {
      learnedCorrect += 1;
    } else {
      learnedErrors.push({
        rowId: row.sourceRef.originalId,
        gold: row.semanticGold,
        predicted: pred.label,
        logits: pred.logits,
      });
    }
  }

  const uniqueProjectionsTotal = uniqueMap.size;
  const uniqueProjectionsCorrect = [...uniqueMap.values()].filter(Boolean).length;
  const unresolvedCount = validation.unresolvedRows.length;
  const overallDenominator = validation.rows.length;
  const overallCorrect = fixedCorrect + learnedCorrect;

  return {
    totalRows: validation.rows.length,
    overallCorrect,
    overallDenominator,
    overallAccuracy: overallDenominator > 0 ? overallCorrect / overallDenominator : null,
    fixed: {
      total: validation.fixedRows.length,
      correct: fixedCorrect,
      status: validation.fixedRows.length > 0 ? "evaluated" : "not_applicable",
      accuracy: validation.fixedRows.length > 0 ? fixedCorrect / validation.fixedRows.length : null,
      errors: fixedErrors,
    },
    learned: {
      total: validation.learnedRows.length,
      correct: learnedCorrect,
      status: validation.learnedRows.length > 0 ? "evaluated" : "not_applicable",
      accuracy: validation.learnedRows.length > 0 ? learnedCorrect / validation.learnedRows.length : null,
      uniqueProjectionsTotal,
      uniqueProjectionsCorrect,
      errors: learnedErrors,
    },
    unresolved: {
      total: unresolvedCount,
      status: "unassessable_retained_in_denominator",
      rowIds: validation.unresolvedRows.map(r => r.sourceRef.originalId),
      rows: validation.unresolvedRows.map(r => ({
        rowId: r.sourceRef.originalId,
        reason: r.unresolvedReason ?? "unresolved provenance",
      })),
    },
    packageImmutableVerified,
  };
}

export async function executeStandardRunner(
  command: StandardRunnerCommand,
  config: StandardRunnerConfig,
  options: {
    readonly signal?: AbortSignal;
    readonly onProgress?: (event: L2TrainingEvent) => void;
  } = {},
): Promise<{
  readonly exitCode: number;
  readonly report: StandardHeadRunReport;
}> {
  const wallStartNs = process.hrtime.bigint();
  const startedAt = new Date().toISOString();
  const runId = `std-${command}-${config.head}-${Date.now().toString(36)}`;
  const outputDir = resolve(config.outputDir);
  await mkdir(outputDir, { recursive: true });

  const reportJsonPath = join(outputDir, "run-report.json");
  const reportMdPath = join(outputDir, "run-report.md");
  const checkpointPath =
    config.checkpointPath !== undefined
      ? resolve(config.checkpointPath)
      : command === "train" || command === "resume"
        ? join(outputDir, "checkpoint.json")
        : null;
  const candidatePackagePath =
    command === "train" || command === "resume"
      ? config.candidatePackagePath !== undefined
        ? resolve(config.candidatePackagePath)
        : join(outputDir, "candidate-hybrid-package.json")
      : null;
  const eventLogPath =
    config.eventLogPath !== undefined
      ? resolve(config.eventLogPath)
      : command === "train" || command === "resume"
        ? join(outputDir, "progress-events.jsonl")
        : null;

  let packageLoadSeconds = 0;
  let backendLoadSeconds: number | null = 0;
  let loadSeconds: number | null = 0;
  let validationSeconds = 0;
  let optimizationSeconds: number | null = 0;
  let previousOptimizationSeconds: number | null = 0;
  let checkpointIOSeconds: number | null = 0;
  let evaluationSeconds = 0;

  const finalizeReport = async (
    partial: Omit<
      StandardHeadRunReport,
      | "schema"
      | "runId"
      | "command"
      | "head"
      | "phase"
      | "startedAt"
      | "endedAt"
      | "wallSeconds"
      | "validationSeconds"
      | "dataValidationSeconds"
      | "packageLoadSeconds"
      | "backendLoadSeconds"
      | "loadSeconds"
      | "optimizationSeconds"
      | "cumulativeOptimizationSeconds"
      | "previousOptimizationSeconds"
      | "checkpointIOSeconds"
      | "evaluationSeconds"
      | "otherProcessOverheadSeconds"
      | "timingSemantics"
      | "paths"
      | "lastPersistedStep"
    > & {
      readonly lastPersistedStep?: number | null;
    },
    exitCode: number,
  ) => {
    const endedAt = new Date().toISOString();
    const wallSeconds = Number(process.hrtime.bigint() - wallStartNs) / 1e9;
    loadSeconds =
      backendLoadSeconds !== null ? packageLoadSeconds + backendLoadSeconds : null;
    const accountedPhases =
      loadSeconds !== null && optimizationSeconds !== null && checkpointIOSeconds !== null
        ? validationSeconds + loadSeconds + optimizationSeconds + checkpointIOSeconds + evaluationSeconds
        : null;
    const otherProcessOverheadSeconds =
      accountedPhases !== null && wallSeconds >= accountedPhases
        ? wallSeconds - accountedPhases
        : null;
    const cumulativeOptimizationSeconds =
      optimizationSeconds !== null && previousOptimizationSeconds !== null
        ? previousOptimizationSeconds + optimizationSeconds
        : null;
    const report: StandardHeadRunReport = {
      schema: "nnanything.l2.standard-run-report.v1",
      runId,
      command,
      head: config.head,
      phase: config.phase,
      startedAt,
      endedAt,
      wallSeconds,
      validationSeconds,
      dataValidationSeconds: validationSeconds,
      packageLoadSeconds,
      backendLoadSeconds,
      loadSeconds,
      optimizationSeconds,
      cumulativeOptimizationSeconds,
      previousOptimizationSeconds,
      checkpointIOSeconds,
      evaluationSeconds,
      otherProcessOverheadSeconds,
      timingSemantics: {
        mutuallyExclusivePhases: true,
        wallEquation:
          "wallSeconds = actual monotonic process wall clock; when all phase measurements are available, otherProcessOverheadSeconds = wallSeconds - (validationSeconds + loadSeconds + optimizationSeconds + checkpointIOSeconds + evaluationSeconds)",
        loadEquation:
          "loadSeconds = packageLoadSeconds + backendLoadSeconds (deviceLoad + dataPrepare + reload)",
        optimizationNote:
          "optimizationSeconds is the pure step forward/backward/parameter-update compute time from backend stepMs measurements (strictly excluding package/device load, data preparation, checkpoint I/O, and post-fit evaluation); if backend step timing is unavailable, optimizationSeconds is null and throughput is not computed.",
      },
      paths: {
        inputPackagePath: resolve(config.inputPackagePath),
        outputDir,
        checkpointPath,
        candidatePackagePath:
          partial.status === "completed" ? candidatePackagePath : null,
        eventLogPath,
        reportJsonPath,
        reportMdPath,
      },
      lastPersistedStep: partial.lastPersistedStep ?? null,
      ...partial,
    };
    await writeAtomicText(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`);
    await writeAtomicText(reportMdPath, formatMarkdownReport(report));
    return { exitCode, report };
  };

  // 1. Load hybrid package (`cli.hybrid-package.v1`)
  const loadStartNs = process.hrtime.bigint();
  let originalPackageRawBytes: string | null = null;
  let hybridResource: HybridPackageResource;
  try {
    originalPackageRawBytes = await readFile(resolve(config.inputPackagePath), "utf8");
    hybridResource = await createHybridPackageResource(
      JSON.parse(originalPackageRawBytes),
      config.handwiredRoot,
      resolve(config.inputPackagePath),
    );
  } catch (err) {
    packageLoadSeconds = Number(process.hrtime.bigint() - loadStartNs) / 1e9;
    const message = err instanceof Error ? err.message : String(err);
    return finalizeReport(
      {
        status: "failed",
        stepsThisInvocation: 0,
        stepsCumulative: 0,
        resumedFromStep: null,
        budgetSteps: config.budget?.budgetSteps ?? 0,
        processedRows: 0,
        learnedRows: 0,
        fixedRows: 0,
        unresolvedRows: 0,
        uniqueOriginalProjections: 0,
        uniqueHybridProjections: 0,
        uniqueLearnedProjections: 0,
        samplesPerSecond: null,
        stepsPerSecond: null,
        throughputDenominator: null,
        stopReason: "package_load_failed",
        error: { code: "HYBRID_CONTRACT_ERROR", message },
        backend: {
          computeBackend: "none",
          device: "none",
          dtype: "float32",
          threads: 1,
          optimizer: "none",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: null,
          changedParameterCount: 0,
        },
        evaluation: null,
        dataGateSummary: {
          status: "NOT_RUN",
          perSource: [],
          violations: [],
          coverageLimits: [],
        },
      },
      1,
    );
  }
  packageLoadSeconds = Number(process.hrtime.bigint() - loadStartNs) / 1e9;

  // Reject DEV/VERIFY sources inside `train` or `resume` before data validation
  if (
    (command === "train" || command === "resume")
    && config.evalSources !== undefined
    && config.evalSources.length > 0
  ) {
    const violation: DataInvalidViolation = {
      code: "DATA_INVALID",
      source: config.evalSources[0]!.path,
      rowIndex: null,
      rowId: null,
      reason: "fit/resume process strictly refuses evalSources (DEV/VERIFY paths must not enter train/resume)",
    };
    return finalizeReport(
      {
        status: "DATA_INVALID",
        stepsThisInvocation: 0,
        stepsCumulative: 0,
        resumedFromStep: null,
        budgetSteps: config.budget?.budgetSteps ?? 0,
        processedRows: 0,
        learnedRows: 0,
        fixedRows: 0,
        unresolvedRows: 0,
        uniqueOriginalProjections: 0,
        uniqueHybridProjections: 0,
        uniqueLearnedProjections: 0,
        samplesPerSecond: null,
        stepsPerSecond: null,
        throughputDenominator: null,
        stopReason: "DATA_INVALID",
        error: violation,
        backend: {
          computeBackend: "none",
          device: "none",
          dtype: "float32",
          threads: 1,
          optimizer: "none",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: true,
          changedParameterCount: 0,
        },
        evaluation: null,
        dataGateSummary: {
          status: "DATA_INVALID",
          perSource: [],
          violations: [violation],
          coverageLimits: [],
        },
      },
      1,
    );
  }

  // 2. Run Data Gate (`validateStandardTrainingData` or `convertSamplesToUnifiedJsonl`)
  const valStartNs = process.hrtime.bigint();
  const activeSources =
    command === "evaluate"
      ? (config.evalSources ?? config.sources ?? [])
      : command === "convert-samples" || command === "validate-data"
        ? (config.sources ?? config.trainSources ?? config.evalSources ?? [])
        : (config.trainSources ?? []);
  const expectedPartition: "TRAIN" | "DEV" =
    command === "evaluate"
      ? (activeSources[0]?.expectedPartition ?? "DEV")
      : (command === "validate-data" || command === "convert-samples")
        ? (activeSources[0]?.expectedPartition ?? "TRAIN")
        : "TRAIN";

  if (command === "convert-samples") {
    const outJsonl = config.convertedJsonlPath ?? join(outputDir, "converted-samples.jsonl");
    const convReportPath = join(outputDir, "sample-migration-report.json");
    const { validation, outputWritten } = await convertSamplesToUnifiedJsonl({
      head: config.head,
      expectedPartition,
      sources: activeSources,
      hybridResource,
      outputJsonlPath: outJsonl,
      reportJsonPath: convReportPath,
      ...(config.filterMultiPartitionJson !== undefined
        ? { filterMultiPartitionJson: config.filterMultiPartitionJson }
        : {}),
    });
    validationSeconds = Number(process.hrtime.bigint() - valStartNs) / 1e9;
    const isInvalid = validation.status === "DATA_INVALID" || !outputWritten;
    return finalizeReport(
      {
        status: isInvalid ? "DATA_INVALID" : "not_trained",
        stepsThisInvocation: 0,
        stepsCumulative: 0,
        resumedFromStep: null,
        budgetSteps: 0,
        processedRows: validation.counts.totalRows,
        learnedRows: validation.counts.learnedRows,
        fixedRows: validation.counts.fixedRows,
        unresolvedRows: validation.counts.unresolvedRows,
        uniqueOriginalProjections: validation.counts.originalUniqueProjections,
        uniqueHybridProjections: validation.counts.hybridUniqueProjections,
        uniqueLearnedProjections: validation.counts.learnedUniqueProjections,
        samplesPerSecond: null,
        stepsPerSecond: null,
        throughputDenominator: null,
        stopReason: isInvalid ? "DATA_INVALID" : "sample_migration_completed",
        error: validation.firstViolation,
        backend: {
          computeBackend: "none",
          device: "none",
          dtype: "float32",
          threads: 1,
          optimizer: "none",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: true,
          changedParameterCount: 0,
        },
        evaluation: null,
        dataGateSummary: {
          status: validation.status,
          perSource: validation.perSource,
          violations: validation.violations,
          coverageLimits: validation.coverageLimits,
        },
      },
      isInvalid ? 1 : 0,
    );
  }

  const validation = await validateStandardTrainingData({
    head: config.head,
    expectedPartition,
    sources: activeSources,
    hybridResource,
    ...(config.filterMultiPartitionJson !== undefined
      ? { filterMultiPartitionJson: config.filterMultiPartitionJson }
      : {}),
    allowUnresolvedForEvaluation: command === "evaluate",
  });
  validationSeconds = Number(process.hrtime.bigint() - valStartNs) / 1e9;

  if (validation.status === "DATA_INVALID") {
    return finalizeReport(
      {
        status: "DATA_INVALID",
        stepsThisInvocation: 0,
        stepsCumulative: 0,
        resumedFromStep: null,
        budgetSteps: config.budget?.budgetSteps ?? 0,
        processedRows: validation.counts.totalRows,
        learnedRows: validation.counts.learnedRows,
        fixedRows: validation.counts.fixedRows,
        unresolvedRows: validation.counts.unresolvedRows,
        uniqueOriginalProjections: validation.counts.originalUniqueProjections,
        uniqueHybridProjections: validation.counts.hybridUniqueProjections,
        uniqueLearnedProjections: validation.counts.learnedUniqueProjections,
        samplesPerSecond: null,
        stepsPerSecond: null,
        throughputDenominator: null,
        stopReason: "DATA_INVALID",
        error: validation.firstViolation,
        backend: {
          computeBackend: "none",
          device: "none",
          dtype: "float32",
          threads: 1,
          optimizer: "none",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: true,
          changedParameterCount: 0,
        },
        evaluation: null,
        dataGateSummary: {
          status: validation.status,
          perSource: validation.perSource,
          violations: validation.violations,
          coverageLimits: validation.coverageLimits,
        },
      },
      1,
    );
  }

  if (command === "validate-data") {
    const status: StandardRunnerStatus =
      validation.status === "NO_LEARNED_ROWS" ? "NO_LEARNED_ROWS" : "not_trained";
    return finalizeReport(
      {
        status,
        stepsThisInvocation: 0,
        stepsCumulative: 0,
        resumedFromStep: null,
        budgetSteps: config.budget?.budgetSteps ?? 0,
        processedRows: validation.counts.totalRows,
        learnedRows: validation.counts.learnedRows,
        fixedRows: validation.counts.fixedRows,
        unresolvedRows: validation.counts.unresolvedRows,
        uniqueOriginalProjections: validation.counts.originalUniqueProjections,
        uniqueHybridProjections: validation.counts.hybridUniqueProjections,
        uniqueLearnedProjections: validation.counts.learnedUniqueProjections,
        samplesPerSecond: null,
        stepsPerSecond: null,
        throughputDenominator: null,
        stopReason: validation.status === "NO_LEARNED_ROWS" ? "NO_LEARNED_ROWS" : "validation_only",
        error: null,
        backend: {
          computeBackend: "none",
          device: "none",
          dtype: "float32",
          threads: 1,
          optimizer: "none",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: true,
          changedParameterCount: 0,
        },
        evaluation: null,
        dataGateSummary: {
          status: validation.status,
          perSource: validation.perSource,
          violations: validation.violations,
          coverageLimits: validation.coverageLimits,
        },
      },
      0,
    );
  }

  if (command === "evaluate") {
    const evalStartNs = process.hrtime.bigint();
    const afterPackageRawBytes = await readFile(resolve(config.inputPackagePath), "utf8");
    const packageImmutableVerified = originalPackageRawBytes === afterPackageRawBytes;
    const evaluation = evaluateValidatedRows(
      hybridResource,
      validation,
      packageImmutableVerified,
    );
    evaluationSeconds = Number(process.hrtime.bigint() - evalStartNs) / 1e9;
    return finalizeReport(
      {
        status: "not_trained",
        stepsThisInvocation: 0,
        stepsCumulative: 0,
        resumedFromStep: null,
        budgetSteps: 0,
        processedRows: validation.counts.totalRows,
        learnedRows: validation.counts.learnedRows,
        fixedRows: validation.counts.fixedRows,
        unresolvedRows: validation.counts.unresolvedRows,
        uniqueOriginalProjections: validation.counts.originalUniqueProjections,
        uniqueHybridProjections: validation.counts.hybridUniqueProjections,
        uniqueLearnedProjections: validation.counts.learnedUniqueProjections,
        samplesPerSecond: null,
        stepsPerSecond: null,
        throughputDenominator: null,
        stopReason: "evaluation_only",
        error: null,
        backend: {
          computeBackend: "none",
          device: "js-float32-hybrid-circuit",
          dtype: "float32",
          threads: 1,
          optimizer: "none",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: true,
          changedParameterCount: 0,
        },
        evaluation,
        dataGateSummary: {
          status: validation.status,
          perSource: validation.perSource,
          violations: validation.violations,
          coverageLimits: validation.coverageLimits,
        },
      },
      0,
    );
  }

  // 3. Handle `NO_LEARNED_ROWS` in `train` or `resume` (Scenario 5)
  if (validation.status === "NO_LEARNED_ROWS") {
    return finalizeReport(
      {
        status: "NO_LEARNED_ROWS",
        stepsThisInvocation: 0,
        stepsCumulative: 0,
        resumedFromStep: null,
        budgetSteps: config.budget?.budgetSteps ?? 0,
        processedRows: validation.counts.totalRows,
        learnedRows: 0,
        fixedRows: validation.counts.fixedRows,
        unresolvedRows: validation.counts.unresolvedRows,
        uniqueOriginalProjections: validation.counts.originalUniqueProjections,
        uniqueHybridProjections: validation.counts.hybridUniqueProjections,
        uniqueLearnedProjections: 0,
        samplesPerSecond: null,
        stepsPerSecond: null,
        throughputDenominator: null,
        stopReason: "NO_LEARNED_ROWS",
        error: null,
        backend: {
          computeBackend: "none",
          device: "none",
          dtype: "float32",
          threads: 1,
          optimizer: "none",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: true,
          changedParameterCount: 0,
        },
        evaluation: null,
        dataGateSummary: {
          status: "NO_LEARNED_ROWS",
          perSource: validation.perSource,
          violations: [],
          coverageLimits: validation.coverageLimits,
        },
      },
      0,
    );
  }

  // 4. Execute `train` or `resume` via `runBackendFit`
  if (config.budget === undefined) {
    return finalizeReport(
      {
        status: "failed",
        stepsThisInvocation: 0,
        stepsCumulative: 0,
        resumedFromStep: null,
        budgetSteps: 0,
        processedRows: validation.counts.totalRows,
        learnedRows: validation.counts.learnedRows,
        fixedRows: validation.counts.fixedRows,
        unresolvedRows: 0,
        uniqueOriginalProjections: validation.counts.originalUniqueProjections,
        uniqueHybridProjections: validation.counts.hybridUniqueProjections,
        uniqueLearnedProjections: validation.counts.learnedUniqueProjections,
        samplesPerSecond: null,
        stepsPerSecond: null,
        throughputDenominator: null,
        stopReason: "missing_budget_config",
        error: { code: "CONFIG_ERROR", message: "train/resume requires config.budget" },
        backend: {
          computeBackend: "none",
          device: "none",
          dtype: "float32",
          threads: 1,
          optimizer: "none",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: true,
          changedParameterCount: 0,
        },
        evaluation: null,
        dataGateSummary: {
          status: validation.status,
          perSource: validation.perSource,
          violations: [],
          coverageLimits: validation.coverageLimits,
        },
      },
      1,
    );
  }

  const computeBackend: L2ComputeBackend = config.computeBackend ?? "batch-cpu";
  const isResume = command === "resume";
  let priorCheckpointStep = 0;
  if (isResume) {
    if (checkpointPath === null || !existsSync(checkpointPath)) {
      return finalizeReport(
        {
          status: "failed",
          stepsThisInvocation: 0,
          stepsCumulative: 0,
          resumedFromStep: null,
          budgetSteps: config.budget.budgetSteps,
          processedRows: validation.counts.totalRows,
          learnedRows: validation.counts.learnedRows,
          fixedRows: validation.counts.fixedRows,
          unresolvedRows: 0,
          uniqueOriginalProjections: validation.counts.originalUniqueProjections,
          uniqueHybridProjections: validation.counts.hybridUniqueProjections,
          uniqueLearnedProjections: validation.counts.learnedUniqueProjections,
          samplesPerSecond: null,
          stepsPerSecond: null,
          throughputDenominator: null,
          stopReason: "missing_checkpoint_for_resume",
          error: {
            code: "RESUME_ERROR",
            message: `resume requires an existing committed checkpoint at ${checkpointPath ?? "<null>"}`,
          },
          backend: {
            computeBackend,
            device: "none",
            dtype: "float32",
            threads: 1,
            optimizer: "full_batch_sgd",
            recipeNote: RECIPE_NOTE,
          },
          headIsolation: {
            trainedHead: config.head,
            frozenHeadsUnchanged: true,
            changedParameterCount: 0,
          },
          evaluation: null,
          dataGateSummary: {
            status: validation.status,
            perSource: validation.perSource,
            violations: [],
            coverageLimits: validation.coverageLimits,
          },
        },
        1,
      );
    }
    const existingCkpt = await readL2Checkpoint(checkpointPath);
    priorCheckpointStep = existingCkpt.completedUpdates;
    const priorTiming = await readCumulativeTimingState(checkpointPath);
    if (priorTiming !== null) {
      previousOptimizationSeconds = priorTiming.cumulativeOptimizationSeconds;
    }
  } else if (eventLogPath !== null && existsSync(eventLogPath)) {
    await rm(eventLogPath, { force: true });
  }

  const cancelController = new AbortController();
  if (options.signal !== undefined) {
    if (options.signal.aborted) {
      cancelController.abort();
    } else {
      options.signal.addEventListener("abort", () => cancelController.abort(), { once: true });
    }
  }

  let wasCancelledEvent = false;
  let pureStepComputeMs = 0;
  let measuredStepCount = 0;
  let observedCompletedUpdates = priorCheckpointStep;
  let observedLastPersistedStep: number | null = isResume ? priorCheckpointStep : null;
  let observedDevice = "unknown";
  let observedCheckpointWriteMs = 0;
  let observedCheckpointEvents = 0;
  const stepMsByUpdate = new Map<number, number>();

  let fitResult;
  try {
    fitResult = await runBackendFit({
      handwiredRoot: config.handwiredRoot,
      specs: {
        R: hybridResource.profile.heads.R.spec,
        D: hybridResource.profile.heads.D.spec,
        E: hybridResource.profile.heads.E.spec,
        A: hybridResource.profile.heads.A.spec,
      },
      rows: validation.learnedTrainingRows,
      trainHeads: [config.head],
      seed: config.budget.seed,
      learningRate: config.budget.learningRate,
      epochs: config.budget.budgetSteps,
      stopCheckpoints: [],
      initialProfile: hybridResource.profile,
      computeBackend,
      ...(checkpointPath !== null ? { checkpointPath } : {}),
      checkpointEverySteps: config.budget.checkpointEverySteps ?? 1,
      resume: isResume,
      ...(config.budget.updatesThisRun !== undefined
        ? { updatesThisRun: config.budget.updatesThisRun }
        : {}),
      ...(eventLogPath !== null ? { eventLogPath } : {}),
      signal: cancelController.signal,
      onProgress: event => {
        if (event.state === "paused_or_cancelled" || event.phase === "cancelled") {
          wasCancelledEvent = true;
        }
        if (typeof event.device === "string" && event.device.length > 0 && event.device !== "unknown") {
          observedDevice = event.device;
        }
        if (typeof event.completedUpdates === "number" && Number.isFinite(event.completedUpdates)) {
          observedCompletedUpdates = Math.max(observedCompletedUpdates, event.completedUpdates);
        }
        if (
          event.error !== undefined
          && typeof event.error.completedUpdates === "number"
          && Number.isFinite(event.error.completedUpdates)
        ) {
          observedCompletedUpdates = Math.max(observedCompletedUpdates, event.error.completedUpdates);
        }
        if (typeof event.lastPersistedStep === "number" && Number.isFinite(event.lastPersistedStep)) {
          observedLastPersistedStep =
            observedLastPersistedStep === null
              ? event.lastPersistedStep
              : Math.max(observedLastPersistedStep, event.lastPersistedStep);
        }
        if (
          event.error !== undefined
          && typeof event.error.lastPersistedStep === "number"
          && Number.isFinite(event.error.lastPersistedStep)
        ) {
          observedLastPersistedStep =
            observedLastPersistedStep === null
              ? event.error.lastPersistedStep
              : Math.max(observedLastPersistedStep, event.error.lastPersistedStep);
        }
        if (
          event.type === "checkpoint"
          && typeof event.stepMs === "number"
          && Number.isFinite(event.stepMs)
          && event.stepMs >= 0
        ) {
          observedCheckpointWriteMs += event.stepMs;
          observedCheckpointEvents += 1;
        }
        if (
          event.type === "step"
          && typeof event.stepMs === "number"
          && Number.isFinite(event.stepMs)
          && event.stepMs > 0
        ) {
          pureStepComputeMs += event.stepMs;
          measuredStepCount += 1;
          stepMsByUpdate.set(event.completedUpdates, event.stepMs);
        }
        options.onProgress?.(event);
      },
    });
  } catch (err) {
    if (checkpointPath !== null && existsSync(checkpointPath)) {
      try {
        const committedCkpt = await readL2Checkpoint(checkpointPath);
        if (
          typeof committedCkpt.completedUpdates === "number"
          && Number.isFinite(committedCkpt.completedUpdates)
        ) {
          observedLastPersistedStep = committedCkpt.completedUpdates;
          observedCompletedUpdates = Math.max(
            observedCompletedUpdates,
            committedCkpt.completedUpdates,
          );
        }
        if (
          observedDevice === "unknown"
          && typeof committedCkpt.device === "string"
          && committedCkpt.device.length > 0
        ) {
          observedDevice = committedCkpt.device;
        }
      } catch {
        // Ignore unreadable checkpoint on failure
      }
    }

    const resumedFromStep = isResume ? priorCheckpointStep : null;
    const stepsCumulative = observedCompletedUpdates;
    const stepsThisInvocation = Math.max(0, stepsCumulative - priorCheckpointStep);

    backendLoadSeconds = null;
    checkpointIOSeconds =
      observedCheckpointEvents > 0
        ? observedCheckpointWriteMs / 1000
        : observedLastPersistedStep === (isResume ? priorCheckpointStep : null)
          ? 0
          : null;
    optimizationSeconds =
      stepsThisInvocation === 0
        ? 0
        : measuredStepCount === stepsThisInvocation && pureStepComputeMs > 0
          ? pureStepComputeMs / 1000
          : null;

    if (checkpointPath !== null && existsSync(checkpointPath)) {
      await writeCumulativeTimingState(checkpointPath, {
        cumulativeOptimizationSeconds:
          optimizationSeconds !== null && previousOptimizationSeconds !== null
            ? previousOptimizationSeconds + optimizationSeconds
            : null,
        cumulativeCheckpointIOSeconds: checkpointIOSeconds ?? 0,
        cumulativeValidationSeconds: validationSeconds,
        cumulativeLoadSeconds: packageLoadSeconds,
        cumulativeWallSeconds: Number(process.hrtime.bigint() - wallStartNs) / 1e9,
        completedSteps: observedLastPersistedStep ?? priorCheckpointStep,
      });
    }

    const learnedRowDenom = validation.counts.learnedRows * stepsThisInvocation;
    const samplesPerSecond =
      optimizationSeconds !== null && optimizationSeconds > 0 && learnedRowDenom > 0
        ? learnedRowDenom / optimizationSeconds
        : null;
    const stepsPerSecond =
      optimizationSeconds !== null && optimizationSeconds > 0 && stepsThisInvocation > 0
        ? stepsThisInvocation / optimizationSeconds
        : null;
    const throughputDenominator =
      stepsThisInvocation === 0
        ? null
        : optimizationSeconds !== null && optimizationSeconds > 0
          ? `learnedRows(${validation.counts.learnedRows}) * stepsThisInvocation(${stepsThisInvocation}) / optimizationSeconds`
          : "optimizationSeconds_unavailable";

    const message = err instanceof Error ? err.message : String(err);
    return finalizeReport(
      {
        status: "failed",
        stepsThisInvocation,
        stepsCumulative,
        resumedFromStep,
        lastPersistedStep: observedLastPersistedStep,
        budgetSteps: config.budget.budgetSteps,
        processedRows: validation.counts.totalRows,
        learnedRows: validation.counts.learnedRows,
        fixedRows: validation.counts.fixedRows,
        unresolvedRows: validation.counts.unresolvedRows,
        uniqueOriginalProjections: validation.counts.originalUniqueProjections,
        uniqueHybridProjections: validation.counts.hybridUniqueProjections,
        uniqueLearnedProjections: validation.counts.learnedUniqueProjections,
        samplesPerSecond,
        stepsPerSecond,
        throughputDenominator,
        stopReason: "backend_fit_failed",
        error: { code: "BACKEND_FIT_ERROR", message },
        backend: {
          computeBackend,
          device: observedDevice,
          dtype: "float32",
          threads: 1,
          optimizer: "full_batch_sgd",
          recipeNote: RECIPE_NOTE,
        },
        headIsolation: {
          trainedHead: config.head,
          frozenHeadsUnchanged: null,
          changedParameterCount: null,
        },
        evaluation: null,
        dataGateSummary: {
          status: validation.status,
          perSource: validation.perSource,
          violations: [],
          coverageLimits: validation.coverageLimits,
        },
      },
      1,
    );
  }

  const backendTimings = fitResult.timings ?? {};
  const deviceLoadSec = (backendTimings.deviceLoadMs ?? 0) / 1000;
  const dataPrepSec = (backendTimings.dataPrepareMs ?? 0) / 1000;
  const reloadSec = (backendTimings.reloadMs ?? 0) / 1000;
  const firstComputeSec = (backendTimings.firstComputeMs ?? 0) / 1000;
  const ckptWriteSec = (backendTimings.checkpointWriteMs ?? 0) / 1000;
  const rawEvalSec = (backendTimings.evaluationMs ?? 0) / 1000;

  // Mutually exclusive phase assignment:
  // - backendLoadSeconds = deviceLoad + dataPrepare + reload
  // - optimizationSeconds = pure step compute (sum of step.stepMs across committed updates),
  //   strictly from backend measurements without wall-clock fallback or 1e-6 floor;
  //   if any committed step lacks stepMs, optimizationSeconds is null and throughput is disabled.
  // - checkpointIOSeconds = bridge checkpoint writes + candidate package save
  // - evaluationSeconds = post-fit evaluation (rawEvalSec minus firstComputeSec, which belongs to step 1)
  backendLoadSeconds = deviceLoadSec + dataPrepSec + reloadSec;
  checkpointIOSeconds = ckptWriteSec;
  evaluationSeconds = Math.max(0, rawEvalSec - firstComputeSec);

  const stepsCumulative = fitResult.report.epochsCompleted;
  const resumedFromStep = isResume ? (fitResult.resumedFromStep ?? priorCheckpointStep) : null;
  const stepsThisInvocation = Math.max(0, stepsCumulative - (resumedFromStep ?? 0));

  optimizationSeconds =
    stepsThisInvocation === 0
      ? 0
      : measuredStepCount === stepsThisInvocation && pureStepComputeMs > 0
        ? pureStepComputeMs / 1000
        : null;

  await writeCumulativeTimingState(checkpointPath, {
    cumulativeOptimizationSeconds:
      optimizationSeconds !== null && previousOptimizationSeconds !== null
        ? previousOptimizationSeconds + optimizationSeconds
        : null,
    cumulativeCheckpointIOSeconds: checkpointIOSeconds,
    cumulativeValidationSeconds: validationSeconds,
    cumulativeLoadSeconds: packageLoadSeconds + backendLoadSeconds,
    cumulativeWallSeconds: Number(process.hrtime.bigint() - wallStartNs) / 1e9,
    completedSteps: stepsCumulative,
  });

  const frozenHeadsUnchanged = checkFrozenHeadsUnchanged(
    hybridResource.package,
    fitResult.profile,
    config.head,
  );
  if (!frozenHeadsUnchanged) {
    throw new Error(`Frozen head parameters were mutated during ${config.head} training!`);
  }

  const isIncompleteOrCancelled =
    wasCancelledEvent || stepsCumulative < config.budget.budgetSteps;

  if (!isIncompleteOrCancelled && candidatePackagePath !== null) {
    const ckptWriteStartNs = process.hrtime.bigint();
    const updatedPackage = withUpdatedHeadParameters(
      hybridResource.package,
      config.head,
      fitResult.profile.heads[config.head].parameters,
    );
    await saveHybridPackageAtomic(candidatePackagePath, updatedPackage);
    checkpointIOSeconds += Number(process.hrtime.bigint() - ckptWriteStartNs) / 1e9;
  }

  const status: StandardRunnerStatus = isIncompleteOrCancelled
    ? "paused_or_cancelled"
    : "completed";
  const stopReason = wasCancelledEvent
    ? "controlled_cancel"
    : isIncompleteOrCancelled
      ? "bounded_updates_this_run"
      : "budget_reached";

  const learnedRowDenom = validation.counts.learnedRows * stepsThisInvocation;
  const samplesPerSecond =
    optimizationSeconds !== null && optimizationSeconds > 0 && learnedRowDenom > 0
      ? learnedRowDenom / optimizationSeconds
      : null;
  const stepsPerSecond =
    optimizationSeconds !== null && optimizationSeconds > 0 && stepsThisInvocation > 0
      ? stepsThisInvocation / optimizationSeconds
      : null;

  return finalizeReport(
    {
      status,
      stepsThisInvocation,
      stepsCumulative,
      resumedFromStep,
      lastPersistedStep: fitResult.lastPersistedStep ?? observedLastPersistedStep,
      budgetSteps: config.budget.budgetSteps,
      processedRows: validation.counts.totalRows,
      learnedRows: validation.counts.learnedRows,
      fixedRows: validation.counts.fixedRows,
      unresolvedRows: validation.counts.unresolvedRows,
      uniqueOriginalProjections: validation.counts.originalUniqueProjections,
      uniqueHybridProjections: validation.counts.hybridUniqueProjections,
      uniqueLearnedProjections: validation.counts.learnedUniqueProjections,
      samplesPerSecond,
      stepsPerSecond,
      throughputDenominator:
        stepsThisInvocation === 0
          ? null
          : optimizationSeconds !== null && optimizationSeconds > 0
            ? `learnedRows(${validation.counts.learnedRows}) * stepsThisInvocation(${stepsThisInvocation}) / optimizationSeconds`
            : "optimizationSeconds_unavailable",
      stopReason,
      error: null,
      backend: {
        computeBackend,
        device: fitResult.device,
        dtype: "float32",
        threads: 1,
        optimizer: "full_batch_sgd",
        recipeNote: RECIPE_NOTE,
      },
      headIsolation: {
        trainedHead: config.head,
        frozenHeadsUnchanged,
        changedParameterCount: fitResult.report.changedParameters,
      },
      evaluation: null,
      dataGateSummary: {
        status: validation.status,
        perSource: validation.perSource,
        violations: [],
        coverageLimits: validation.coverageLimits,
      },
    },
    0,
  );
}

export async function runStandardRunnerCli(argv: readonly string[]): Promise<number> {
  const args = [...argv];
  const command = args[0] as StandardRunnerCommand | undefined;
  const validCommands: readonly StandardRunnerCommand[] = [
    "validate-data",
    "train",
    "warmstart",
    "resume",
    "evaluate",
    "evaluate-dev",
    "warmstart-acceptance",
    "convert-samples",
  ];
  if (command === undefined || !validCommands.includes(command)) {
    process.stderr.write(
      `Usage: l2-standard-runner <validate-data|train|warmstart|resume|evaluate|evaluate-dev|warmstart-acceptance|convert-samples> --config <config.json>\n`,
    );
    return 2;
  }
  const configIdx = args.indexOf("--config");
  const configPath = configIdx >= 0 ? args[configIdx + 1] : undefined;
  if (typeof configPath !== "string" || configPath.length === 0) {
    process.stderr.write("Missing required --config <config.json>\n");
    return 2;
  }
  const commandStartNs = process.hrtime.bigint();
  const parsedConfig: unknown = JSON.parse(
    await readFile(resolve(configPath), "utf8"),
  );
  if (
    command === "warmstart"
    && (
      parsedConfig === null
      || typeof parsedConfig !== "object"
      || Array.isArray(parsedConfig)
      || (parsedConfig as Readonly<Record<string, unknown>>).schema
        !== "nnanything.unified.runner-config.v1"
    )
  ) {
    process.stderr.write(
      "command=warmstart requires nnanything.unified.runner-config.v1\n",
    );
    return 2;
  }
  if (
    parsedConfig !== null
    && typeof parsedConfig === "object"
    && !Array.isArray(parsedConfig)
    && (parsedConfig as Readonly<Record<string, unknown>>).schema
      === "nnanything.unified.runner-config.v1"
  ) {
    return executeUnifiedRunnerRoute(command, parsedConfig as UnifiedRunnerConfig, {
      commandStartNs,
      configLoadSeconds: monotonicSeconds(commandStartNs),
    });
  }
  const rawConfig = parsedConfig as StandardRunnerConfig;
  const cliAbortController = new AbortController();
  const onSignal = () => {
    cliAbortController.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const { exitCode } = await executeStandardRunner(command, rawConfig, {
      signal: cliAbortController.signal,
    });
    return exitCode;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

export async function executeUnifiedRunnerRoute(
  command: StandardRunnerCommand,
  config: UnifiedRunnerConfig,
  timingStart?: {
    readonly commandStartNs: bigint;
    readonly configLoadSeconds: number;
  },
): Promise<number> {
  if (command === "evaluate") {
    const outputDir = resolve(config.outputDir);
    await mkdir(outputDir, { recursive: true });
    const result = await runUnifiedRunnerEvaluate({
      commandStartNs: timingStart?.commandStartNs ?? process.hrtime.bigint(),
      startedAt: new Date().toISOString(),
      route: config.route,
      phase: config.phase,
      encoderVersion: config.encoderVersion,
      outputDir,
      evaluate: config.evaluate,
    });
    await writeUnifiedRunnerReceiptFiles(
      outputDir,
      result.report.runId,
      `${JSON.stringify(result.report, null, 2)}\n`,
      result.markdown,
    );
    return result.exitCode;
  }
  if (command === "evaluate-dev") {
    const outputDir = resolve(config.outputDir);
    await mkdir(outputDir, { recursive: true });
    const result = await runUnifiedRunnerEvaluateDev({
      commandStartNs: timingStart?.commandStartNs ?? process.hrtime.bigint(),
      startedAt: new Date().toISOString(),
      route: config.route,
      phase: config.phase,
      encoderVersion: config.encoderVersion,
      outputDir,
      evaluateDev: config.evaluateDev,
    });
    await writeUnifiedRunnerReceiptFiles(
      outputDir,
      result.report.runId,
      `${JSON.stringify(result.report, null, 2)}\n`,
      result.markdown,
    );
    return result.exitCode;
  }
  if (command === "warmstart-acceptance") {
    const outputDir = resolve(config.outputDir);
    await mkdir(outputDir, { recursive: true });
    const result = await runUnifiedWarmStartAcceptance({
      commandStartNs: timingStart?.commandStartNs ?? process.hrtime.bigint(),
      startedAt: new Date().toISOString(),
      route: config.route,
      phase: config.phase,
      encoderVersion: config.encoderVersion,
      outputDir,
      warmstartAcceptance: config.warmstartAcceptance,
    });
    await writeUnifiedRunnerReceiptFiles(
      outputDir,
      result.report.runId,
      `${JSON.stringify(result.report, null, 2)}\n`,
      result.markdown,
    );
    return result.exitCode;
  }
  if (
    command !== "validate-data"
    && command !== "convert-samples"
    && command !== "train"
    && command !== "warmstart"
    && command !== "resume"
  ) {
    process.stderr.write(
      `Unified runner route is NOT_READY for ${command}; no fitter or legacy fallback was used.\n`,
    );
    return 2;
  }

  const startedAt = new Date().toISOString();
  const commandStartNs = timingStart?.commandStartNs ?? process.hrtime.bigint();
  let loadSeconds = timingStart?.configLoadSeconds ?? 0;
  let dataValidationSeconds: number | null = null;
  let optimizationSeconds: number | null = null;
  let checkpointIoSecs: UnifiedCheckpointIoTiming | null = null;
  let cumulative: UnifiedCumulativeTiming | null = null;
  let attemptOptimizerSteps: number | null = null;
  let attemptProcessedRows: number | null = null;
  let completedOptimizerSteps: number | null = null;
  let completedProcessedRows: number | null = null;
  let warmStart: NonNullable<UnifiedRunnerReport["warmStart"]> | null = null;
  let warmStartFrom: UnifiedWarmStartSource | undefined;
  let warmStartLineage: UnifiedWarmStartLineage | undefined;
  let warmStartSourcePackageLoadSeconds = 0;
  const outputDir = resolve(config.outputDir);
  await mkdir(outputDir, { recursive: true });
  const searchVersion = isLiteralSearchEncoder(config.encoderVersion) ? config.encoderVersion : undefined;
  const verifiedInputs = searchVersion !== undefined || config.encoderVersion === SYMBOL_SELECTOR_ENCODER_VERSION
    || [SWIFT_QUERY_ENCODER_VERSION, SWIFT_QUERY_CONTRAST_ENCODER_VERSION].includes(config.encoderVersion)
    || config.training?.modelId === SWIFT_QUERY_MODEL_ID
    || config.encoderVersion === CPP_DECLARATION_ENCODER_VERSION || config.training?.modelId === CPP_DECLARATION_MODEL_ID
    || config.encoderVersion === CPP_DIRECT_CALL_ENCODER_VERSION || config.training?.modelId === CPP_DIRECT_CALL_MODEL_ID
    || config.encoderVersion === CPP_TWO_HOP_ENCODER_VERSION || config.training?.modelId === CPP_TWO_HOP_MODEL_ID
    || config.encoderVersion === CPP_LOCAL_ORIGIN_ENCODER_VERSION || config.training?.modelId === CPP_LOCAL_ORIGIN_MODEL_ID
    || config.encoderVersion === CPP_LOCAL_SINK_ENCODER_VERSION || config.training?.modelId === CPP_LOCAL_SINK_MODEL_ID
    || config.encoderVersion === CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION || config.encoderVersion === CPP_LOCAL_SINK_ORDER_ENCODER_VERSION
    || config.encoderVersion === CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION
    || config.encoderVersion === CPP_NAMED_CALL_REFS_ENCODER_VERSION || config.training?.modelId === CPP_NAMED_CALL_REFS_MODEL_ID
    || config.encoderVersion === RUST_DECLARATION_ENCODER_VERSION || config.encoderVersion === RUST_DECLARATION_DOC_ENCODER_VERSION
    || config.encoderVersion === RUST_DECLARATION_INNER_DOC_ENCODER_VERSION
    || config.training?.modelId === RUST_DECLARATION_MODEL_ID
    || rustCallRelationFrozenVersion(config.encoderVersion) !== undefined || config.training?.modelId === RUST_CALL_RELATION_MODEL_ID
    || rustValueRelationFrozenVersion(config.encoderVersion) !== undefined || config.training?.modelId === RUST_VALUE_RELATION_MODEL_ID
    || config.encoderVersion === RUST_VALUE_SINK_ENCODER_VERSION || config.encoderVersion === RUST_VALUE_SINK_SCOPE_ENCODER_VERSION
    || config.training?.modelId === RUST_VALUE_SINK_MODEL_ID
    || config.rustSinkOrdinalBalance !== undefined
    || config.encoderVersion === RUST_MODULE_LAYOUT_ENCODER_VERSION || config.training?.modelId === RUST_MODULE_LAYOUT_MODEL_ID
    || config.encoderVersion === RUST_PINNED_CALL_ENCODER_VERSION || config.encoderVersion === RUST_PINNED_CALL_STATE_ENCODER_VERSION
    || config.training?.modelId === RUST_PINNED_CALL_MODEL_ID
    || config.rustPinnedShapeBalance !== undefined
    || config.rustModuleTerminalBalance !== undefined
    || config.rustCallShadowGroupIds !== undefined || config.rustCallParentUnknownGroupIds !== undefined || config.rustCallFirstFitConfigPath !== undefined
    || config.rustDeclarationPositiveGroupIds !== undefined
    || config.rustDeclarationBalanceParentConfigPath !== undefined
    || config.encoderVersion === PYTHON_SYMBOL_ENCODER_VERSION || config.training?.modelId === PYTHON_SYMBOL_MODEL_ID
    || config.encoderVersion === PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION || config.training?.modelId === PYTHON_SYMBOL_CONTEXT_MODEL_ID
    || config.encoderVersion === PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION || config.training?.modelId === PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID
    || pythonAnalysisModel(config.encoderVersion) !== undefined || config.training?.modelId === PYTHON_CALL_MODEL_ID
    || config.training?.modelId === PYTHON_LOCAL_VALUE_MODEL_ID
    || config.encoderVersion === NAMED_DECLARATION_ENCODER_VERSION || config.training?.modelId === NAMED_DECLARATION_MODEL_ID
    || config.encoderVersion === NAMED_REEXPORT_ENCODER_VERSION || config.training?.modelId === NAMED_REEXPORT_MODEL_ID
    || config.training?.modelId === SYMBOL_SELECTOR_MODEL_ID || config.training?.modelId === VALUE_FLOW_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_BRANCH_EXPERIMENT_ID || config.training?.modelId === VALUE_FLOW_MIRRORED_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_LOCAL_PARAMETER_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID
    || config.training?.modelId === VALUE_FLOW_RETURN_ORIGIN_EXPERIMENT_ID
    || isValueFlowBranchEncoder(config.encoderVersion);
  if (command === "warmstart" || verifiedInputs) {
    // A warm-start failure before the optimizer is still an optimizer with zero
    // steps; the accepted contract requires this explicit zero for evidence.
    completedOptimizerSteps = 0;
  }
  const noteCheckpointIo = (io: UnifiedCheckpointIoTiming): void => {
    checkpointIoSecs = checkpointIoSecs === null
      ? io
      : addCheckpointIoTiming(checkpointIoSecs, io);
  };
  const notePackageReload = (seconds: number): void => {
    checkpointIoSecs = checkpointIoSecs === null
      ? { serializeSeconds: 0, atomicReplaceSeconds: 0, packageReloadSeconds: seconds, totalSeconds: seconds }
      : addPackageReloadSeconds(checkpointIoSecs, seconds);
  };

  if (command === "validate-data") {
    const validationStartedNs = process.hrtime.bigint();
    let validationFailure: string | undefined;
    let boundInputs: Awaited<ReturnType<typeof loadVerifiedFitInputs>> | undefined;
    if (verifiedInputs) {
      try {
        boundInputs = await loadVerifiedFitInputs(command, config, searchVersion);
      } catch (error) {
        validationFailure = error instanceof Error ? error.message : String(error);
      }
    }
    const validatedGate = await validateUnified64SlotTrainingData(config.dataGate, boundInputs?.rows ?? (validationFailure ? [] : undefined));
    const dataGate = validationFailure === undefined ? validatedGate : {
      ...validatedGate,
      status: "DATA_INVALID" as const,
      firstViolation: { reasonCode: "ROW_SCHEMA_INVALID" as const, rowId: null, message: validationFailure },
      violations: [
        { reasonCode: "ROW_SCHEMA_INVALID" as const, rowId: null, message: validationFailure },
        ...validatedGate.violations,
      ],
    };
    dataValidationSeconds = monotonicSeconds(validationStartedNs);
    const endedAt = new Date().toISOString();
    const totalWallSeconds = monotonicSeconds(commandStartNs);
    const status =
      dataGate.status === "DATA_INVALID"
        ? "DATA_INVALID"
        : dataGate.status === "NO_LEARNED_ROWS"
          ? "NO_LEARNED_ROWS"
          : "READY";
    const runId = nextUnifiedRunId(command);
    const receiptPaths = unifiedRunnerReceiptPaths(outputDir, runId);
    const report = {
      schema: "nnanything.unified.run-report.v1",
      runId,
      command,
      route: config.route,
      phase: config.phase,
      encoderVersion: config.encoderVersion,
      status,
      startedAt,
      endedAt,
      wallSeconds: totalWallSeconds,
      optimizerSteps: verifiedInputs ? 0 : null,
      processedRows: null,
      committedOptimizerSteps: verifiedInputs ? 0 : null,
      committedProcessedRows: null,
      stopReason: status,
      ...(validationFailure === undefined ? {} : { error: { code: "DATA_INVALID", message: validationFailure } }),
      thisRun: {
        loadSeconds,
        dataValidationSeconds,
        optimizationSeconds: 0,
        checkpointIoSecs: null,
        evaluationSeconds: null,
        totalWallSeconds,
        attemptOptimizerSteps: verifiedInputs ? 0 : null,
        attemptProcessedRows: null,
        completedOptimizerSteps: verifiedInputs ? 0 : null,
        completedProcessedRows: null,
        rowsPerSecond: null,
        throughputDenominator: null,
      },
      cumulative,
      dataGate,
      ...(boundInputs && (boundInputs.singletonGroupsExcluded !== undefined || boundInputs.optimizationWeight !== undefined) ? { counts: {
        studentGroups: boundInputs.student.length,
        studentRows: studentRowsForRunner(boundInputs.student).length,
        trainableGroups: boundInputs.groups.length,
        singletonGroupsExcluded: boundInputs.singletonGroupsExcluded,
        ...(boundInputs.optimizationWeight === undefined ? {} : { optimizationWeight: boundInputs.optimizationWeight }),
        ...(boundInputs.optimizationGroupWeights === undefined ? {} : { optimizationGroupWeights: boundInputs.optimizationGroupWeights }),
      } } : {}),
      hybridPackageLoaded: false,
      paths: {
        inputPackagePath: null,
        outputDir,
        reportJsonPath: receiptPaths.perRunJsonPath,
        reportMdPath: receiptPaths.perRunMdPath,
      },
    };
    const markdownContent = [
      `# Unified Runner Route Report (${report.runId})`,
      "",
      `- Command: \`${report.command}\``,
      `- Route: \`${report.route.domain}/${report.route.decisionKind}\``,
      `- Phase: \`${report.phase}\``,
      `- Status: \`${report.status}\``,
      `- Data Gate Status: \`${report.dataGate.status}\``,
      `- Data Gate Learned Rows: \`${report.dataGate.counts.learnedRows}\``,
      `- Hybrid Package Loaded: \`${String(report.hybridPackageLoaded)}\``,
      `- Input Package Path: \`${String(report.paths.inputPackagePath)}\``,
      "",
    ].join("\n");
    await writeUnifiedRunnerReceiptFiles(
      outputDir,
      runId,
      `${JSON.stringify(report, null, 2)}\n`,
      markdownContent,
    );
    return status === "DATA_INVALID" ? 1 : 0;
  }

  const corpus = requireUnifiedCorpus(config);
  const studentRowsPath = resolve(corpus.studentRowsPath);
  const supervisionRowsPath = resolve(corpus.supervisionRowsPath);
  const dataGateRowsPath = resolve(config.dataGate.rowsPath);
  const packagePath = resolve(corpus.packagePath);
  const checkpointPath = unifiedCheckpointPath(config);
  let dataGate: UnifiedDataGateResult | null = null;
  let counts: UnifiedRunnerCounts | null = null;
  let trainReport: UnifiedTrainReport | null = null;
  let packageReload: UnifiedPackageReloadReceipt | null = null;
  let checkpointReload: UnifiedCheckpointReloadReceipt | null = null;
  let resumedFromEpoch: number | null = null;
  let error: UnifiedRunnerReport["error"] = null;

  const finalize = async (
    status: UnifiedRunnerOutputStatus,
    exitCode: number,
  ): Promise<number> => {
    const endedAt = new Date().toISOString();
    const totalWallSeconds = monotonicSeconds(commandStartNs);
    const rejectedBeforeOptimization = status === "DATA_INVALID" && completedOptimizerSteps === 0 && (optimizationSeconds ?? 0) === 0;
    const rowsPerSecond =
      completedProcessedRows !== null
      && completedProcessedRows > 0
      && optimizationSeconds !== null
      && optimizationSeconds > 0
        ? completedProcessedRows / optimizationSeconds
        : null;
    const runId = nextUnifiedRunId(command);
    const receiptPaths = unifiedRunnerReceiptPaths(outputDir, runId);
    const report: UnifiedRunnerReport = {
      schema: "nnanything.unified.run-report.v1",
      runId,
      command,
      route: config.route,
      phase: config.phase,
      encoderVersion: config.encoderVersion,
      status,
      startedAt,
      endedAt,
      wallSeconds: totalWallSeconds,
      optimizerSteps: completedOptimizerSteps,
      processedRows: completedProcessedRows,
      committedOptimizerSteps: cumulative?.optimizerSteps ?? (rejectedBeforeOptimization ? 0 : null),
      committedProcessedRows: cumulative?.processedRows ?? null,
      stopReason: trainReport?.stopReason ?? null,
      thisRun: {
        loadSeconds,
        dataValidationSeconds,
        optimizationSeconds: optimizationSeconds ?? (rejectedBeforeOptimization ? 0 : null),
        checkpointIoSecs,
        evaluationSeconds: null,
        totalWallSeconds,
        attemptOptimizerSteps: attemptOptimizerSteps ?? (rejectedBeforeOptimization ? 0 : null),
        attemptProcessedRows,
        completedOptimizerSteps,
        completedProcessedRows,
        rowsPerSecond,
        throughputDenominator: optimizationSeconds !== null && optimizationSeconds > 0
          ? "optimizationSeconds"
          : null,
      },
      cumulative,
      dataGate,
      counts,
      trainReport,
      ...(warmStart === null ? {} : { warmStart }),
      packageReload,
      checkpointReload,
      resumedFromEpoch,
      error,
      candidateState: { calibration: "uncalibrated", adoption: "not_applied" },
      hybridPackageLoaded: false,
      paths: {
        inputPackagePath: null,
        outputDir,
        reportJsonPath: receiptPaths.perRunJsonPath,
        reportMdPath: receiptPaths.perRunMdPath,
        studentRowsPath,
        supervisionRowsPath,
        dataGateRowsPath,
        packagePath,
        checkpointPath,
      },
    };
    await writeUnifiedRunnerReport(outputDir, report);
    return exitCode;
  };

  const amendmentError = unifiedRunnerCeilingAmendmentError(command, config.training);
  if (amendmentError !== null) {
    error = { code: "CONFIG_ERROR", message: amendmentError };
    return await finalize("failed", 1);
  }
  const warmStartConfigError = unifiedRunnerWarmStartConfigError(command, config);
  if (warmStartConfigError !== null) {
    error = { code: "CONFIG_ERROR", message: warmStartConfigError };
    return await finalize("failed", 1);
  }

  try {
    if (command === "convert-samples") {
      const admissions = await loadUnifiedFamilyAdmissions(corpus.admissionsPath);
      const familyDirs = await discoverUnifiedFamilyDirs(corpus.root);
      const episodes: RelationStepEpisode[] = [];
      const supervisionRows: SupervisionRow[] = [];
      for (const familyDir of familyDirs) {
        const manifest = await loadUnifiedFamilyManifestSource(familyDir);
        requireAdmittedTrainingSource(admissions, manifest.sourceGroup);
        requireAdmittedSourcePartition(admissions, manifest.sourceGroup, manifest.partition);
        const stepwiseStudentPath = join(familyDir, STEPWISE_STUDENT_OBSERVATIONS_FILE);
        const stepwiseSupervisionPath = join(familyDir, STEPWISE_SUPERVISION_FILE);
        const hasStepwiseStudent = existsSync(stepwiseStudentPath);
        const hasStepwiseSupervision = existsSync(stepwiseSupervisionPath);
        if (hasStepwiseStudent !== hasStepwiseSupervision) {
          throw new UnifiedTrainDataError(
            `family ${familyDir} must provide both ${STEPWISE_STUDENT_OBSERVATIONS_FILE} and ${STEPWISE_SUPERVISION_FILE}`,
          );
        }
        const familyEpisodes = hasStepwiseStudent
          ? await loadStepwiseEpisodeFamily(familyDir)
          : await loadEpisodeFamily(familyDir);
        for (const episode of familyEpisodes) {
          requireAdmittedTrainingSource(admissions, episode.sourceGroup);
          requireAdmittedSourcePartition(admissions, episode.sourceGroup, episode.partition);
        }
        episodes.push(...familyEpisodes);
        if (hasStepwiseStudent) {
          const familySupervisionRows = await loadStepwiseSupervisionFamily(familyDir);
          for (const row of familySupervisionRows) {
            requireAdmittedTrainingSource(admissions, row.sourceGroup);
            requireAdmittedSourcePartition(admissions, row.sourceGroup, row.partition);
          }
          supervisionRows.push(...familySupervisionRows);
        } else {
          const familyGold = await loadGoldFamily(familyDir);
          for (const gold of familyGold) {
            requireAdmittedTrainingSource(admissions, gold.sourceGroup);
            requireAdmittedSourcePartition(admissions, gold.sourceGroup, gold.partition);
          }
          supervisionRows.push(...familyGold.map(record => convertGoldToSupervisionRow(record)));
        }
      }
      const studentGroups = episodes.map(episode => convertEpisodeToStudentGroup(episode));
      episodes.forEach((episode, index) => {
        const group = studentGroups[index];
        if (group === undefined || episode.sourceCandidateRefs === undefined) return;
        const expected = [...episode.sourceCandidateRefs].sort();
        const actual = group.candidates.map(candidate => candidate.candidateRef).sort();
        if (JSON.stringify(expected) !== JSON.stringify(actual)) {
          throw new UnifiedTrainDataError(
            `stepwise S_g mismatch for ${episode.sourceGroup}/${episode.sampleId}/${episode.stepId}: `
            + `source=${JSON.stringify(expected)} generated=${JSON.stringify(actual)}`,
          );
        }
      });
      const studentRows = studentRowsForRunner(studentGroups);
      await writeJsonlAtomic(studentRowsPath, studentRows);
      counts = {
        studentGroups: studentGroups.length,
        studentRows: studentRows.length,
        supervisionRows: 0,
        labelMissingExcluded: 0,
        trainableGroups: 0,
        learnedRows: 0,
      };

      await writeJsonlAtomic(supervisionRowsPath, supervisionRows);
      const gateRows = dataGateRowsForRunner(studentGroups, supervisionRows, config.route);
      await writeJsonlAtomic(dataGateRowsPath, gateRows);
      const convertValidationStartedNs = process.hrtime.bigint();
      try {
        dataGate = await validateUnified64SlotTrainingData({
          ...config.dataGate,
          rowsPath: dataGateRowsPath,
        });
      } finally {
        dataValidationSeconds = (dataValidationSeconds ?? 0) + monotonicSeconds(convertValidationStartedNs);
      }
      let trainableGroups = 0;
      if (dataGate.status !== "DATA_INVALID") {
        trainableGroups = buildEncodedGroups(studentGroups, supervisionRows).length;
      }
      counts = {
        studentGroups: studentGroups.length,
        studentRows: studentRows.length,
        supervisionRows: supervisionRows.length,
        labelMissingExcluded: dataGate.counts.labelMissingExcluded,
        trainableGroups,
        learnedRows: dataGate.counts.learnedRows,
      };
      if (dataGate.status === "DATA_INVALID") {
        const firstViolation = dataGate.firstViolation;
        error = firstViolation !== null && firstViolation.reasonCode === "ALLOWED_NOT_SUBSET"
          ? {
              ...firstViolation,
              message: firstViolation.message.replace("is not in S_g", "is outside S_g"),
            }
          : firstViolation;
        return await finalize("DATA_INVALID", 1);
      }
      return await finalize(dataGate.status === "NO_LEARNED_ROWS" ? "NO_LEARNED_ROWS" : "READY", 0);
    }

    const trainConfig = buildUnifiedTrainConfig(config);
    if (command === "warmstart") {
      const sourcePackagePath = resolve(config.warmStart!.sourcePackagePath);
      assertWarmStartPathsDistinct(sourcePackagePath, packagePath, checkpointPath);
      const sourceLoadStartedNs = process.hrtime.bigint();
      let loadedSource: UnifiedModelPackageResource;
      try {
        loadedSource = await loadUnifiedModelPackageFromFile(sourcePackagePath);
      } catch (caught) {
        warmStartSourcePackageLoadSeconds = monotonicSeconds(sourceLoadStartedNs);
        loadSeconds += warmStartSourcePackageLoadSeconds;
        throw new WarmStartRunnerError(
          "WARMSTART_SOURCE_INVALID",
          `warm start source package at ${sourcePackagePath} is missing or invalid: ${
            caught instanceof Error ? caught.message : String(caught)
          }`,
          caught,
        );
      }
      warmStartSourcePackageLoadSeconds = monotonicSeconds(sourceLoadStartedNs);
      loadSeconds += warmStartSourcePackageLoadSeconds;
      warmStart = {
        sourceModelId: loadedSource.package.modelId,
        sourceVersion: loadedSource.package.version,
        sourcePackagePath: loadedSource.packagePath,
        sourcePackageLoadSeconds: warmStartSourcePackageLoadSeconds,
        epochZero: null,
        initializer: "inherited_package",
        inheritanceSource: "source_package",
        sourcePackageLoadedThisRun: true,
        sourceTiming: null,
        sourceTimingReason: "package_carries_no_training_timing",
      };
      assertWarmStartCompatible(loadedSource, config, trainConfig);
      warmStartFrom = {
        tensors: loadedSource.package.tensors,
        modelId: loadedSource.package.modelId,
        version: loadedSource.package.version,
        route: loadedSource.package.route,
        encoderVersion: loadedSource.package.encoderVersion,
        sourcePackagePath: loadedSource.packagePath,
      };
    }

    const loadStartedNs = process.hrtime.bigint();
    const boundInputs = verifiedInputs ? await loadVerifiedFitInputs(command, config, searchVersion) : undefined;
    let admissions: ReadonlyMap<string, UnifiedFamilyAdmission>;
    let studentGroups: readonly StudentGroup[];
    let supervisionRows: readonly SupervisionRow[];
    try {
      admissions = await loadUnifiedFamilyAdmissions(corpus.admissionsPath);
      studentGroups = boundInputs?.student ?? await loadStudentRowsFile(studentRowsPath);
      supervisionRows = boundInputs?.supervision ?? await loadSupervisionRowsFile(supervisionRowsPath);
      for (const group of studentGroups) {
        requireAdmittedTrainingSource(admissions, group.sourceGroup);
      }
      for (const row of supervisionRows) {
        requireAdmittedTrainingSource(admissions, row.sourceGroup);
      }
    } finally {
      loadSeconds += monotonicSeconds(loadStartedNs);
    }
    const dataValidationStartedNs = process.hrtime.bigint();
    let encodedGroups: readonly EncodedGroup[];
    try {
      dataGate = await validateUnified64SlotTrainingData(config.dataGate, boundInputs?.rows);
      encodedGroups = dataGate.status === "DATA_INVALID"
        ? []
        : boundInputs?.groups ?? buildEncodedGroups(studentGroups, supervisionRows);
    } finally {
      dataValidationSeconds = (dataValidationSeconds ?? 0) + monotonicSeconds(dataValidationStartedNs);
    }
    counts = {
      studentGroups: studentGroups.length,
      studentRows: studentRowsForRunner(studentGroups).length,
      supervisionRows: supervisionRows.length,
      labelMissingExcluded: dataGate.counts.labelMissingExcluded,
      trainableGroups: encodedGroups.length,
      ...(boundInputs?.singletonGroupsExcluded === undefined ? {} : { singletonGroupsExcluded: boundInputs.singletonGroupsExcluded }),
      ...(boundInputs?.optimizationWeight === undefined ? {} : { optimizationWeight: boundInputs.optimizationWeight }),
      ...(boundInputs?.optimizationGroupWeights === undefined ? {} : { optimizationGroupWeights: boundInputs.optimizationGroupWeights }),
      learnedRows: dataGate.counts.learnedRows,
    };
    if (dataGate.status === "DATA_INVALID") {
      error = dataGate.firstViolation;
      return await finalize("DATA_INVALID", 1);
    }
    if (dataGate.status === "NO_LEARNED_ROWS" || (boundInputs?.singletonGroupsExcluded !== undefined && encodedGroups.length === 0)) {
      optimizationSeconds = 0;
      return await finalize("NO_LEARNED_ROWS", 0);
    }
    const nonFiniteInput = findNonFiniteUnifiedInput(encodedGroups);
    if (nonFiniteInput !== null) {
      trainReport = nonFiniteUnifiedTrainReport(encodedGroups.length, nonFiniteInput);
      error = { code: "non_finite", message: nonFiniteInput };
      return await finalize("failed", 1);
    }
    const cppOrigin = [CPP_LOCAL_ORIGIN_ENCODER_VERSION, CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION].includes(config.encoderVersion);
    const cppSink = [CPP_LOCAL_SINK_ENCODER_VERSION, CPP_LOCAL_SINK_ORDER_ENCODER_VERSION,
      CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION].includes(config.encoderVersion);
    const cppNamed = config.encoderVersion === CPP_NAMED_CALL_REFS_ENCODER_VERSION;
    const cppFit = cppOrigin || cppSink || cppNamed
      || [CPP_DECLARATION_ENCODER_VERSION, CPP_DIRECT_CALL_ENCODER_VERSION, CPP_TWO_HOP_ENCODER_VERSION].includes(config.encoderVersion);
    const swiftFit = [SWIFT_QUERY_ENCODER_VERSION, SWIFT_QUERY_CONTRAST_ENCODER_VERSION].includes(config.encoderVersion);
    if ((cppFit || swiftFit) && (existsSync(packagePath) || existsSync(checkpointPath))) {
      throw new UnifiedTrainDataError(`${swiftFit ? "Swift" : "C++"} refuses to overwrite a saved candidate or checkpoint`);
    }
    let resumeFrom: UnifiedTrainingCheckpoint | undefined;
    if (command === "resume") {
      const checkpointLoadStartedNs = process.hrtime.bigint();
      try {
        resumeFrom = await loadUnifiedTrainingCheckpointFromFile(checkpointPath);
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        error = { code: "CHECKPOINT_INVALID", message };
        loadSeconds += monotonicSeconds(checkpointLoadStartedNs);
        return await finalize("failed", 1);
      } finally {
        if (resumeFrom !== undefined) {
          loadSeconds += monotonicSeconds(checkpointLoadStartedNs);
        }
      }
      resumedFromEpoch = resumeFrom.completedEpochs;
      cumulative = resumeFrom.timing?.cumulative ?? null;
      if (resumeFrom.warmStart !== undefined) {
        warmStart = {
          sourceModelId: resumeFrom.warmStart.sourceModelId,
          sourceVersion: resumeFrom.warmStart.sourceVersion,
          sourcePackagePath: resumeFrom.warmStart.sourcePackagePath,
          sourcePackageLoadSeconds: null,
          epochZero: resumeFrom.warmStart.epochZero,
          initializer: "inherited_package",
          inheritanceSource: "checkpoint",
          sourcePackageLoadedThisRun: false,
          sourceTiming: null,
          sourceTimingReason: "package_carries_no_training_timing",
        };
      }
    }
    const runOptions: UnifiedTrainingRunOptions = {
      ...(resumeFrom !== undefined ? { resumeFrom } : {}),
      ...(warmStartFrom !== undefined ? { warmStartFrom } : {}),
      ...(config.training?.epochsThisRun !== undefined
        ? { epochsThisRun: config.training.epochsThisRun }
        : {}),
    };
    const result = runUnifiedTraining(encodedGroups, trainConfig, runOptions);
    trainReport = result.report;
    warmStartLineage = result.warmStartLineage;
    if (warmStartLineage !== undefined) {
      warmStart = {
        sourceModelId: warmStartLineage.sourceModelId,
        sourceVersion: warmStartLineage.sourceVersion,
        sourcePackagePath: warmStartLineage.sourcePackagePath,
        sourcePackageLoadSeconds: warmStartSourcePackageLoadSeconds,
        epochZero: warmStartLineage.epochZero,
        initializer: "inherited_package",
        inheritanceSource: "source_package",
        sourcePackageLoadedThisRun: true,
        sourceTiming: null,
        sourceTimingReason: "package_carries_no_training_timing",
      };
    }
    optimizationSeconds = result.timing.optimizationSeconds;
    const startEpoch = resumeFrom?.completedEpochs ?? 0;
    const appendedEpochs = result.report.epochs.slice(startEpoch);
    const learnedRows = boundInputs?.singletonGroupsExcluded === undefined ? dataGate.counts.learnedRows : encodedGroups.length;
    attemptOptimizerSteps = appendedEpochs.length;
    completedOptimizerSteps = appendedEpochs.filter(
      record => record.finite && Number.isFinite(record.maxAbsGrad),
    ).length;
    attemptProcessedRows = result.report.status === "failed"
      ? null
      : attemptOptimizerSteps * learnedRows;
    completedProcessedRows = completedOptimizerSteps * learnedRows;
    if (result.report.status === "failed") {
      error = {
        code: result.report.stopReason,
        message: result.report.violations.join("; ") || `training stopped with ${result.report.stopReason}`,
      };
      return await finalize("failed", 1);
    }
    const previousCumulative = resumeFrom?.timing?.cumulative ?? null;
    const resumedWithLegacyTiming = command === "resume" && resumeFrom?.timing === null;
    const committedCumulative: UnifiedCumulativeTiming | null = resumedWithLegacyTiming
      ? null
      : {
          loadSeconds: (previousCumulative?.loadSeconds ?? 0) + loadSeconds,
          dataValidationSeconds:
            (previousCumulative?.dataValidationSeconds ?? 0) + (dataValidationSeconds ?? 0),
          optimizationSeconds:
            (previousCumulative?.optimizationSeconds ?? 0) + result.timing.optimizationSeconds,
          checkpointIoSecs: previousCumulative?.checkpointIoSecs ?? emptyCheckpointIoTiming(),
          totalWallSeconds:
            (previousCumulative?.totalWallSeconds ?? 0)
            + monotonicSeconds(commandStartNs, result.timing.cutPointNs),
          optimizerSteps:
            (previousCumulative?.optimizerSteps ?? 0) + (completedOptimizerSteps ?? 0),
          processedRows:
            (previousCumulative?.processedRows ?? 0) + (completedProcessedRows ?? 0),
        };
    let savedCheckpoint: UnifiedTrainingCheckpoint;
    const checkpointWarmStart = warmStartLineage ?? resumeFrom?.warmStart;
    const checkpointSaveStartedNs = process.hrtime.bigint();
    try {
      if (committedCumulative === null) {
        savedCheckpoint = await saveUnifiedTrainingCheckpoint(
          checkpointPath,
          trainConfig,
          result.report,
          result.tensors,
          undefined,
          checkpointWarmStart,
        );
        noteCheckpointIo({
          serializeSeconds: monotonicSeconds(checkpointSaveStartedNs),
          atomicReplaceSeconds: 0,
          packageReloadSeconds: 0,
          totalSeconds: monotonicSeconds(checkpointSaveStartedNs),
        });
      } else {
        const saved = await saveUnifiedTrainingCheckpointWithTiming(
          checkpointPath,
          trainConfig,
          result.report,
          result.tensors,
          {
            cumulative: committedCumulative,
            timingCutPoint: {
              committedOptimizerSteps: committedCumulative.optimizerSteps,
              committedProcessedRows: committedCumulative.processedRows,
              reason: result.report.status === "paused" ? "paused" : "epoch_commit",
            },
          },
          checkpointWarmStart,
        );
        savedCheckpoint = saved.checkpoint;
        noteCheckpointIo(saved.io);
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      noteCheckpointIo({
        serializeSeconds: monotonicSeconds(checkpointSaveStartedNs),
        atomicReplaceSeconds: 0,
        packageReloadSeconds: 0,
        totalSeconds: monotonicSeconds(checkpointSaveStartedNs),
      });
      error = { code: "CHECKPOINT_SAVE_ERROR", message };
      return await finalize("failed", 1);
    }
    cumulative = committedCumulative;
    const checkpointReloadStartedNs = process.hrtime.bigint();
    try {
      checkpointReload = await verifyUnifiedCheckpointReloadInNewProcess(
        checkpointPath,
        savedCheckpoint,
      );
    } catch (caught) {
      notePackageReload(monotonicSeconds(checkpointReloadStartedNs));
      error = {
        code: "CHECKPOINT_RELOAD_ERROR",
        message: caught instanceof Error ? caught.message : String(caught),
      };
      return await finalize("failed", 1);
    }
    notePackageReload(monotonicSeconds(checkpointReloadStartedNs));
    if (result.report.status === "paused") {
      return await finalize("paused", 0);
    }
    if (cppFit || swiftFit) {
      const unresolved = encodedGroups.filter(group => {
        const candidates = group.candidates.map(candidate => ({ candidateRef: candidate.candidateRef, vector: candidate.input }));
        const decision = scoreTsJsSymbolGroup(candidates, result.tensors);
        return !decision.selected || (!cppOrigin && !cppSink && !cppNamed && group.allowedCandidateRefs.length !== 1)
          || !group.allowedCandidateRefs.includes(decision.selected.candidateRef);
      });
      if (completedOptimizerSteps !== trainConfig.maxEpochs || unresolved.length !== 0) {
        const scope = config.encoderVersion === CPP_DECLARATION_ENCODER_VERSION ? "DECLARATION"
          : config.encoderVersion === CPP_DIRECT_CALL_ENCODER_VERSION ? "DIRECT_CALL" : cppOrigin ? "LOCAL_ORIGIN"
            : cppSink ? "LOCAL_SINK" : cppNamed ? "NAMED_REFERENCE" : "TWO_HOP";
        error = { code: swiftFit ? "SWIFT_QUERY_FIT_INCOMPLETE" : `CPP_${scope}_FIT_INCOMPLETE`,
          message: `${swiftFit ? "Swift source-query" : `C++ ${scope.toLowerCase().replaceAll("_", " ")}`} fit did not satisfy the fixed budget and gold groups: ${unresolved.map(group => group.groupRef).join(", ")}` };
        return await finalize("failed", 1);
      }
    }
    const packageSaveStartedNs = process.hrtime.bigint();
    let savedPackage: UnifiedModelPackage;
    try {
      savedPackage = await saveUnifiedTrainPackage(packagePath, trainConfig, result.tensors);
    } catch (caught) {
      noteCheckpointIo({
        serializeSeconds: monotonicSeconds(packageSaveStartedNs),
        atomicReplaceSeconds: 0,
        packageReloadSeconds: 0,
        totalSeconds: monotonicSeconds(packageSaveStartedNs),
      });
      error = {
        code: "PACKAGE_SAVE_ERROR",
        message: caught instanceof Error ? caught.message : String(caught),
      };
      return await finalize("failed", 1);
    }
    noteCheckpointIo({
      serializeSeconds: monotonicSeconds(packageSaveStartedNs),
      atomicReplaceSeconds: 0,
      packageReloadSeconds: 0,
      totalSeconds: monotonicSeconds(packageSaveStartedNs),
    });
    const packageReloadStartedNs = process.hrtime.bigint();
    try {
      packageReload = await verifyUnifiedPackageReloadInNewProcess(packagePath, savedPackage);
    } catch (caught) {
      notePackageReload(monotonicSeconds(packageReloadStartedNs));
      error = {
        code: "PACKAGE_RELOAD_ERROR",
        message: caught instanceof Error ? caught.message : String(caught),
      };
      return await finalize("failed", 1);
    }
    notePackageReload(monotonicSeconds(packageReloadStartedNs));
    return await finalize("completed", 0);
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    if (
      caught instanceof WarmStartRunnerError
      || caught instanceof UnifiedWarmStartEpochZeroError
    ) {
      error = caught instanceof WarmStartRunnerError && caught.cause !== undefined
        ? { code: caught.code, message, cause: describeErrorCause(caught.cause) }
        : { code: caught.code, message };
      return await finalize("failed", 1);
    }
    if (
      caught instanceof UnifiedTrainDataError
      && message === "unified train requires config.training"
    ) {
      error = { code: "CONFIG_ERROR", message };
      return await finalize("failed", 1);
    }
    if (caught instanceof UnifiedTrainDataError || caught instanceof StepwiseStudentDataError) {
      error = { code: "DATA_INVALID", message };
      return await finalize("DATA_INVALID", 1);
    }
    if (message === "candidate group must be complete before encoding") {
      error = { code: "DATA_INVALID", message };
      return await finalize("DATA_INVALID", 1);
    }
    if (caught instanceof UnifiedTrainingCheckpointError) {
      error = { code: "CHECKPOINT_INVALID", message };
      return await finalize("failed", 1);
    }
    error = { code: "RUNNER_ERROR", message };
    return await finalize("failed", 1);
  }
}

const isMainModule = (() => {
  try {
    return process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMainModule) {
  runStandardRunnerCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(err => {
      process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
