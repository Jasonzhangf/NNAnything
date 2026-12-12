// Real unified 64-slot train config and fitter core (launch contract §2.2/§2.3/§4.4.1).
//
// This module implements the declared fixed recipe and stop/failure exits. It
// does not adopt anything: saving a package is explicit and the caller decides
// where it goes. Missing student/supervision groups, empty A_g, or A_g outside
// S_g fail explicitly before any optimizer step.

import { readFile } from "node:fs/promises";
import type { EncoderMissingMode } from "./unified-encoder.js";
import {
  applyFullBatchSgd,
  cloneTensors,
  createXavierTensors,
  forwardUnifiedScore,
  type MutableUnifiedTensors,
  type UnifiedTensors,
} from "./unified-forward.js";
import { fullBatchEpochStep, type EncodedCandidate, type EncodedGroup, type EpochResult } from "./group-loss.js";
import { DISCOVER_VERIFY_ENCODER_VERSION, isLiteralSearchEncoder, literalSearchSlotMap, LITERAL_SEARCH_RECHECK_ENCODER_VERSION } from "./literal-search-encoder.js";
import { validateLiteralSearchTrainGroups } from "./literal-search-train-data.js";
import type { StudentGroup } from "./unified-student-converter.js";
import type { SupervisionRow } from "./unified-supervision-converter.js";
import {
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
  unifiedTrainingResourceSchemas,
  type ModelRoute,
  type UnifiedModelPackage,
  type UnifiedModelPackageResources,
} from "./unified-model-package.js";
import {
  assertResumeRecipeCompatible,
  createUnifiedTrainingCheckpoint,
  saveUnifiedTrainingCheckpointAtomicWithTiming,
  saveUnifiedTrainingCheckpointAtomic,
  type UnifiedCeilingAmendment,
  type UnifiedTrainingCheckpoint,
  type UnifiedTrainingCheckpointAtomicSaveReceipt,
  type UnifiedWarmStartEpochZeroReceipt,
  type UnifiedWarmStartLineage,
} from "./unified-training-checkpoint.js";
import { UNIFIED_STUDENT_ROW_SCHEMA, type StudentCandidateRow } from "./unified-student-converter.js";
import { UNIFIED_SUPERVISION_ROW_SCHEMA } from "./unified-supervision-converter.js";
import { validateMissingModeConsistency } from "./unified-missing-mode.js";
import { monotonicSeconds, type UnifiedPersistedTiming } from "./unified-timing.js";

export const UNIFIED_TRAIN_CONFIG_SCHEMA = "nnanything.unified.train-config.v1" as const;

export type UnifiedStopReason =
  | "epoch_limit_exhausted"
  | "non_finite"
  | "invocation_budget_exhausted"
  | "data_invalid";

export interface UnifiedTrainConfig {
  readonly schema: typeof UNIFIED_TRAIN_CONFIG_SCHEMA;
  readonly route: ModelRoute;
  readonly inputSchema: "nnanything.unified-step.v1";
  readonly encoderVersion: string;
  readonly architecture: { readonly input: 64; readonly hidden: readonly [64, 64]; readonly output: 1 };
  readonly optimizer: "full_batch_sgd";
  readonly learningRate: number;
  readonly maxEpochs: number;
  readonly seed: number;
  readonly init: "xavier_uniform";
  /** Optional explicit resume-only ceiling; rejected without an inherited checkpoint. */
  readonly ceilingAmendment?: UnifiedCeilingAmendment;
  readonly resources: UnifiedModelPackageResources;
  readonly modelId: string;
  readonly version: string;
}

export const DEFAULT_UNIFIED_TRAIN_RECIPE = Object.freeze({
  optimizer: "full_batch_sgd" as const,
  learningRate: 0.01,
  maxEpochs: 200,
  seed: 20261104,
  init: "xavier_uniform" as const,
});

export interface UnifiedTrainEpochRecord {
  readonly epoch: number;
  readonly epochLoss: number;
  readonly finite: boolean;
  readonly maxAbsGrad: number;
}

export interface UnifiedTrainReport {
  readonly schema: "nnanything.unified.train-report.v1";
  readonly status: "completed" | "paused" | "failed" | "DATA_INVALID";
  readonly stopReason: UnifiedStopReason;
  readonly completedEpochs: number;
  readonly initialLoss: number | null;
  readonly finalLoss: number | null;
  readonly lastDecileMeanAbsDelta: number | null;
  readonly monotonicViolations: number;
  readonly firstMonotonicViolationEpoch: number | null;
  readonly groupCount: number;
  readonly epochs: readonly UnifiedTrainEpochRecord[];
  readonly violations: readonly string[];
}

export interface UnifiedTrainStudentDataset {
  readonly rowsPath: string;
  readonly groups: readonly StudentGroup[];
}

export interface UnifiedTrainSupervisionDataset {
  readonly rowsPath: string;
  readonly rows: readonly SupervisionRow[];
}

export interface UnifiedTrainRunOptions {
  readonly config: UnifiedTrainConfig;
  readonly student: UnifiedTrainStudentDataset;
  readonly supervision: UnifiedTrainSupervisionDataset;
  readonly packageOutPath: string;
}

export interface UnifiedTrainRunReceipt {
  readonly report: UnifiedTrainReport;
  readonly packagePath: string;
  readonly package: UnifiedModelPackage;
  readonly modelId: string;
  readonly version: string;
  readonly resources: UnifiedModelPackageResources;
}

export interface UnifiedTrainingRunOptions {
  /** Continue from this committed checkpoint boundary instead of Xavier init. */
  readonly resumeFrom?: UnifiedTrainingCheckpoint;
  /** Initialize a fresh stage from an accepted source package's tensors. */
  readonly warmStartFrom?: UnifiedWarmStartSource;
  /** Bounded invocation: run at most this many epochs in this call. */
  readonly epochsThisRun?: number;
}

export interface UnifiedWarmStartSource {
  readonly tensors: UnifiedTensors;
  readonly modelId: string;
  readonly version: string;
  readonly route: ModelRoute;
  readonly encoderVersion: string;
  readonly sourcePackagePath: string;
}

export interface UnifiedTrainExecutionTiming {
  readonly optimizationSeconds: number;
  readonly cutPointNs: bigint;
}

export class UnifiedTrainDataError extends Error {
  readonly code = "DATA_INVALID" as const;
  constructor(message: string) {
    super(message);
    this.name = "UnifiedTrainDataError";
  }
}

export class UnifiedWarmStartEpochZeroError extends Error {
  readonly code = "WARMSTART_EPOCH0_MISMATCH" as const;
  constructor(message: string) {
    super(message);
    this.name = "UnifiedWarmStartEpochZeroError";
  }
}

export function validateUnifiedTrainConfig(config: UnifiedTrainConfig): void {
  if (config.schema !== UNIFIED_TRAIN_CONFIG_SCHEMA) throw new TypeError("train config schema mismatch");
  if (config.optimizer !== "full_batch_sgd") throw new TypeError("optimizer must be full_batch_sgd");
  if (config.inputSchema !== "nnanything.unified-step.v1") {
    throw new TypeError("inputSchema must be nnanything.unified-step.v1");
  }
  if (typeof config.encoderVersion !== "string" || config.encoderVersion.length === 0) {
    throw new TypeError("encoderVersion must be a non-empty string");
  }
  const { thresholdsSchema, missingModeSchema } = unifiedTrainingResourceSchemas(config.encoderVersion);
  if (config.resources.thresholdsSchema !== thresholdsSchema) {
    throw new TypeError(`resources.thresholdsSchema must be ${thresholdsSchema}`);
  }
  if (config.resources.missingModeSchema !== missingModeSchema) {
    throw new TypeError(`resources.missingModeSchema must be ${missingModeSchema}`);
  }
  if (!Number.isFinite(config.learningRate) || config.learningRate <= 0) {
    throw new TypeError("learningRate must be positive and finite");
  }
  if (!Number.isInteger(config.maxEpochs) || config.maxEpochs <= 0) {
    throw new TypeError("maxEpochs must be a positive integer");
  }
  if (!Number.isInteger(config.seed)) throw new TypeError("seed must be an integer");
  if (config.init !== "xavier_uniform") throw new TypeError("init must be xavier_uniform");
  const amendment = config.ceilingAmendment;
  if (amendment !== undefined) {
    const keys = Object.keys(amendment);
    if (
      keys.length !== 2
      || !keys.includes("previousMaxEpochs")
      || !keys.includes("amendedMaxEpochs")
    ) {
      throw new TypeError(
        "ceilingAmendment must have exactly previousMaxEpochs and amendedMaxEpochs",
      );
    }
    if (
      !Number.isInteger(amendment.previousMaxEpochs)
      || amendment.previousMaxEpochs <= 0
    ) {
      throw new TypeError("ceilingAmendment.previousMaxEpochs must be a positive integer");
    }
    if (
      !Number.isInteger(amendment.amendedMaxEpochs)
      || amendment.amendedMaxEpochs <= 0
    ) {
      throw new TypeError("ceilingAmendment.amendedMaxEpochs must be a positive integer");
    }
    if (amendment.amendedMaxEpochs <= amendment.previousMaxEpochs) {
      throw new TypeError(
        "ceilingAmendment.amendedMaxEpochs must exceed previousMaxEpochs",
      );
    }
  }
}

export function buildEncodedGroups(
  studentGroups: readonly StudentGroup[],
  supervisionRows: readonly SupervisionRow[],
): readonly EncodedGroup[] {
  const supervisionByGroup = new Map(supervisionRows.map(row => [row.group_id, row]));
  const groups: EncodedGroup[] = [];
  const seen = new Set<string>();
  for (const group of studentGroups) {
    if (seen.has(group.group_id)) throw new UnifiedTrainDataError(`duplicate group ${group.group_id}`);
    seen.add(group.group_id);
    const supervision = supervisionByGroup.get(group.group_id);
    if (!supervision) throw new UnifiedTrainDataError(`missing supervision for ${group.group_id}`);
    if (group.partition !== "TRAIN" || supervision.partition !== "TRAIN") {
      throw new UnifiedTrainDataError(
        `group ${group.group_id} has student=${group.partition} supervision=${supervision.partition}; both partitions must be TRAIN`,
      );
    }
    if (supervision.trainingEligible === false) {
      throw new UnifiedTrainDataError(
        `group ${group.group_id} (source=${group.sourceGroup}, sample=${group.sampleId}, `
        + `step=${group.stepId}) is not training-eligible; `
        + `ineligible supervision must be rejected explicitly`,
      );
    }
    const candidates: EncodedCandidate[] = group.candidates.map(candidate => ({
      candidateRef: candidate.candidateRef,
      input: candidate.input,
      optionSemantics: candidate.optionSemantics,
      candidateKind: candidate.candidateKind,
    }));
    const refs = new Set(candidates.map(candidate => candidate.candidateRef));
    if (!supervision.labelMissing) {
      if (supervision.goldAllowedCandidateRefs.length === 0) {
        throw new UnifiedTrainDataError(`empty A_g for ${group.group_id}`);
      }
      for (const ref of supervision.goldAllowedCandidateRefs) {
        if (!refs.has(ref)) throw new UnifiedTrainDataError(`A_g ref ${ref} outside S_g for ${group.group_id}`);
      }
    } else {
      continue;
    }
    groups.push({ groupRef: group.group_id, candidates, allowedCandidateRefs: supervision.goldAllowedCandidateRefs });
  }
  if (groups.length === 0) throw new UnifiedTrainDataError("no trainable groups");
  return groups;
}

function maxAbsGrad(previous: UnifiedTensors, next: UnifiedTensors, learningRate: number): number {
  let max = 0;
  for (const key of ["W1", "b1", "W2", "b2", "W3", "b3"] as const) {
    const a = previous[key];
    const b = next[key];
    for (let i = 0; i < a.length; i += 1) {
      const delta = Math.abs((b[i] ?? 0) - (a[i] ?? 0)) / learningRate;
      if (delta > max) max = delta;
    }
  }
  return max;
}

function cloneMutable(tensors: UnifiedTensors): MutableUnifiedTensors {
  return {
    W1: [...tensors.W1],
    b1: [...tensors.b1],
    W2: [...tensors.W2],
    b2: [...tensors.b2],
    W3: [...tensors.W3],
    b3: [...tensors.b3],
  };
}

function tensorsExactlyEqual(left: UnifiedTensors, right: UnifiedTensors): boolean {
  for (const key of ["W1", "b1", "W2", "b2", "W3", "b3"] as const) {
    const a = left[key];
    const b = right[key];
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (a[index] !== b[index]) return false;
    }
  }
  return true;
}

function maxAbsTensorDelta(left: UnifiedTensors, right: UnifiedTensors): number {
  let max = 0;
  for (const key of ["W1", "b1", "W2", "b2", "W3", "b3"] as const) {
    const a = left[key];
    const b = right[key];
    if (a.length !== b.length) return Number.POSITIVE_INFINITY;
    for (let index = 0; index < a.length; index += 1) {
      const delta = Math.abs((a[index] ?? 0) - (b[index] ?? 0));
      if (delta > max) max = delta;
    }
  }
  return max;
}

export function checkWarmStartEpochZeroEquality(
  sourceTensors: UnifiedTensors,
  postTensors: UnifiedTensors,
  inputs: readonly (readonly number[])[],
): UnifiedWarmStartEpochZeroReceipt {
  const tensorEquality = tensorsExactlyEqual(sourceTensors, postTensors);
  if (!tensorEquality) {
    throw new UnifiedWarmStartEpochZeroError(
      "warm start epoch-zero tensor equality failed before any optimizer step: "
      + `maxAbsDelta=${maxAbsTensorDelta(sourceTensors, postTensors)}`,
    );
  }
  for (let index = 0; index < inputs.length; index += 1) {
    const input = inputs[index];
    if (input === undefined) continue;
    const sourceScore = forwardUnifiedScore(input, sourceTensors);
    const postScore = forwardUnifiedScore(input, postTensors);
    if (sourceScore !== postScore) {
      throw new UnifiedWarmStartEpochZeroError(
        `warm start epoch-zero forward mismatch at encoded input ${index}: `
        + `checkedInputs=${inputs.length} maxAbsDelta=${Math.abs(sourceScore - postScore)} `
        + `source=${sourceScore} post=${postScore}`,
      );
    }
  }
  return {
    exact: true,
    tensorEquality: true,
    checkedInputs: inputs.length,
    maxAbsDelta: 0,
  };
}

export function runUnifiedTraining(
  groups: readonly EncodedGroup[],
  config: UnifiedTrainConfig,
  options: UnifiedTrainingRunOptions = {},
): {
  readonly report: UnifiedTrainReport;
  readonly tensors: UnifiedTensors;
  readonly timing: UnifiedTrainExecutionTiming;
  readonly warmStartLineage?: UnifiedWarmStartLineage;
} {
  validateUnifiedTrainConfig(config);
  if (groups.length === 0) throw new UnifiedTrainDataError("no trainable groups");
  const version = config.encoderVersion;
  const literalSearch = isLiteralSearchEncoder(version);
  if (literalSearch) {
    try {
      validateLiteralSearchTrainGroups(groups, version);
    } catch (error) {
      throw new UnifiedTrainDataError(error instanceof Error ? error.message : String(error));
    }
    if (config.route.domain !== "cli" || config.route.decisionKind !== "A"
      || (options.warmStartFrom !== undefined && ((version !== LITERAL_SEARCH_RECHECK_ENCODER_VERSION
        && version !== DISCOVER_VERIFY_ENCODER_VERSION)
        || options.warmStartFrom.encoderVersion !== version))) {
      throw new UnifiedTrainDataError("literal search training requires a compatible cli/A initializer");
    }
  }
  const epochsThisRun = options.epochsThisRun;
  if (
    epochsThisRun !== undefined
    && (!Number.isInteger(epochsThisRun) || epochsThisRun <= 0)
  ) {
    throw new TypeError("epochsThisRun must be a positive integer");
  }
  if (options.resumeFrom !== undefined && options.warmStartFrom !== undefined) {
    throw new TypeError("warmStartFrom and resumeFrom are mutually exclusive");
  }
  const tensors: MutableUnifiedTensors = options.resumeFrom !== undefined
    ? cloneTensors(options.resumeFrom.tensors)
    : options.warmStartFrom !== undefined
      ? cloneTensors(options.warmStartFrom.tensors)
      : createXavierTensors(config.seed);
  if (literalSearch) {
    const slots = literalSearchSlotMap(version);
    for (let index = 0; index < tensors.W1.length; index += 1) {
      if (slots[index % slots.length] !== "reserved") continue;
      if ((options.resumeFrom !== undefined || options.warmStartFrom !== undefined) && tensors.W1[index] !== 0) {
        throw new UnifiedTrainDataError("literal search initializer uses reserved input columns");
      }
      tensors.W1[index] = 0;
    }
  }
  const amendment = config.ceilingAmendment;
  if (amendment !== undefined && options.resumeFrom === undefined) {
    throw new TypeError("ceilingAmendment requires an inherited checkpoint");
  }
  const effectiveMaxEpochs = amendment === undefined
    ? config.maxEpochs
    : amendment.amendedMaxEpochs;
  const epochs: UnifiedTrainEpochRecord[] = [];
  const violations: string[] = [];
  let warmStartLineage: UnifiedWarmStartLineage | undefined;
  let startEpoch = 0;
  if (options.resumeFrom !== undefined) {
    assertResumeRecipeCompatible(options.resumeFrom, config);
    startEpoch = options.resumeFrom.completedEpochs;
    if (startEpoch >= effectiveMaxEpochs) {
      throw new UnifiedTrainDataError(
        `checkpoint is already at completedEpochs=${startEpoch} of maxEpochs=${effectiveMaxEpochs}`,
      );
    }
    epochs.push(...options.resumeFrom.epochRecords);
    violations.push(...options.resumeFrom.violations);
  }
  const endEpoch = epochsThisRun === undefined
    ? effectiveMaxEpochs
    : Math.min(effectiveMaxEpochs, startEpoch + epochsThisRun);
  let stopReason: UnifiedStopReason =
    endEpoch >= effectiveMaxEpochs
      ? "epoch_limit_exhausted"
      : "invocation_budget_exhausted";
  if (options.warmStartFrom !== undefined) {
    const checkInputs = groups.flatMap(group =>
      group.candidates.map(candidate => candidate.input)
    );
    const epochZero = checkWarmStartEpochZeroEquality(
      options.warmStartFrom.tensors,
      tensors,
      checkInputs,
    );
    warmStartLineage = {
      kind: "package-warm-start",
      sourceModelId: options.warmStartFrom.modelId,
      sourceVersion: options.warmStartFrom.version,
      sourcePackagePath: options.warmStartFrom.sourcePackagePath,
      sourceRoute: options.warmStartFrom.route,
      sourceEncoderVersion: options.warmStartFrom.encoderVersion,
      epochZero,
    };
  }
  const optimizationStartedNs = process.hrtime.bigint();

  for (let epoch = startEpoch; epoch < endEpoch; epoch += 1) {
    const before = cloneMutable(tensors);
    let result: EpochResult;
    try {
      result = fullBatchEpochStep(tensors, groups, config.learningRate);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      epochs.push({ epoch, epochLoss: Number.NaN, finite: false, maxAbsGrad: Number.NaN });
      violations.push(`epoch ${epoch} produced non-finite scores: ${message}`);
      stopReason = "non_finite";
      break;
    }
    const finite = Number.isFinite(result.loss);
    const grad = finite ? maxAbsGrad(before, tensors, config.learningRate) : Number.NaN;
    epochs.push({ epoch, epochLoss: result.loss, finite, maxAbsGrad: grad });
    if (!finite || !Number.isFinite(grad)) {
      violations.push(`epoch ${epoch} produced a non-finite loss or gradient`);
      stopReason = "non_finite";
      break;
    }
  }
  const cutPointNs = process.hrtime.bigint();
  const optimizationSeconds = monotonicSeconds(optimizationStartedNs, cutPointNs);

  const losses = epochs.filter(record => record.finite).map(record => record.epochLoss);
  let monotonicViolations = 0;
  let firstMonotonicViolationEpoch: number | null = null;
  for (let i = 1; i < losses.length; i += 1) {
    if ((losses[i] as number) > (losses[i - 1] as number)) {
      monotonicViolations += 1;
      if (firstMonotonicViolationEpoch === null) firstMonotonicViolationEpoch = epochs[i]?.epoch ?? null;
    }
  }
  const decileStart = Math.max(0, losses.length - Math.max(1, Math.ceil(losses.length * 0.1)));
  let deltaSum = 0;
  let deltaCount = 0;
  for (let i = Math.max(1, decileStart); i < losses.length; i += 1) {
    deltaSum += Math.abs((losses[i] as number) - (losses[i - 1] as number));
    deltaCount += 1;
  }
  const report: UnifiedTrainReport = {
    schema: "nnanything.unified.train-report.v1",
    status:
      stopReason === "non_finite"
        ? "failed"
        : stopReason === "invocation_budget_exhausted"
          ? "paused"
          : "completed",
    stopReason,
    completedEpochs: epochs.length,
    initialLoss: losses.length > 0 ? (losses[0] as number) : null,
    finalLoss: losses.length > 0 ? (losses[losses.length - 1] as number) : null,
    lastDecileMeanAbsDelta: deltaCount > 0 ? deltaSum / deltaCount : null,
    monotonicViolations,
    firstMonotonicViolationEpoch,
    groupCount: groups.length,
    epochs,
    violations,
  };
  return {
    report,
    tensors: tensors as UnifiedTensors,
    timing: { optimizationSeconds, cutPointNs },
    ...(warmStartLineage === undefined ? {} : { warmStartLineage }),
  };
}

export async function saveUnifiedTrainPackage(
  packagePath: string,
  config: UnifiedTrainConfig,
  tensors: UnifiedTensors,
): Promise<UnifiedModelPackage> {
  const pkg = createUnifiedModelPackage({
    modelId: config.modelId,
    version: config.version,
    route: config.route,
    encoderVersion: config.encoderVersion,
    tensors,
    resources: config.resources,
    calibration: "uncalibrated",
    adoption: "not_applied",
  });
  await saveUnifiedModelPackageAtomic(packagePath, pkg);
  return pkg;
}

export async function saveUnifiedTrainingCheckpoint(
  checkpointPath: string,
  config: UnifiedTrainConfig,
  report: UnifiedTrainReport,
  tensors: UnifiedTensors,
  timing?: UnifiedPersistedTiming,
  warmStart?: UnifiedWarmStartLineage,
): Promise<UnifiedTrainingCheckpoint> {
  const checkpoint = createUnifiedTrainingCheckpoint({
    config,
    completedEpochs: report.completedEpochs,
    epochRecords: report.epochs,
    violations: report.violations,
    tensors,
    ...(timing !== undefined ? { timing } : {}),
    ...(warmStart === undefined ? {} : { warmStart }),
  });
  await saveUnifiedTrainingCheckpointAtomic(checkpointPath, checkpoint);
  return checkpoint;
}

export async function saveUnifiedTrainingCheckpointWithTiming(
  checkpointPath: string,
  config: UnifiedTrainConfig,
  report: UnifiedTrainReport,
  tensors: UnifiedTensors,
  timing: UnifiedPersistedTiming,
  warmStart?: UnifiedWarmStartLineage,
): Promise<{
  readonly checkpoint: UnifiedTrainingCheckpoint;
  readonly io: UnifiedTrainingCheckpointAtomicSaveReceipt["io"];
}> {
  const checkpoint = createUnifiedTrainingCheckpoint({
    config,
    completedEpochs: report.completedEpochs,
    epochRecords: report.epochs,
    violations: report.violations,
    tensors,
    timing,
    ...(warmStart === undefined ? {} : { warmStart }),
  });
  const saved = await saveUnifiedTrainingCheckpointAtomicWithTiming(checkpointPath, checkpoint);
  return { checkpoint, io: saved.io };
}

export interface UnifiedPackageReloadReceipt {
  readonly packagePath: string;
  readonly modelId: string;
  readonly version: string;
  readonly tensorsMatch: boolean;
  readonly thresholdsPath: string;
  readonly missingModeTablePath: string;
  readonly slotMapPath: string | null;
}

export async function verifyUnifiedTrainPackageReload(
  packagePath: string,
  expected: UnifiedModelPackage,
): Promise<UnifiedPackageReloadReceipt> {
  const loaded = await loadUnifiedModelPackageFromFile(packagePath);
  let tensorsMatch = true;
  for (const key of ["W1", "b1", "W2", "b2", "W3", "b3"] as const) {
    const a = expected.tensors[key];
    const b = loaded.package.tensors[key];
    if (a.length !== b.length) {
      tensorsMatch = false;
      break;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) {
        tensorsMatch = false;
        break;
      }
    }
    if (!tensorsMatch) break;
  }
  if (!tensorsMatch) throw new UnifiedTrainDataError("reloaded package tensors differ from the saved package");
  return {
    packagePath: loaded.packagePath,
    modelId: loaded.package.modelId,
    version: loaded.package.version,
    tensorsMatch,
    thresholdsPath: loaded.resolvedResources.thresholdsPath,
    missingModeTablePath: loaded.resolvedResources.missingModeTablePath,
    slotMapPath: loaded.resolvedResources.slotMapPath,
  };
}

function parseJsonl(text: string): unknown[] {
  return text
    .split("\n")
    .filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as unknown);
}

const FORBIDDEN_STUDENT_FIELD_PATTERN = /^(?:gold|allowed|teacher|label|oracle|unknownReason)/i;

function forbiddenStudentFields(record: Readonly<Record<string, unknown>>): readonly string[] {
  return Object.keys(record).filter(field => FORBIDDEN_STUDENT_FIELD_PATTERN.test(field));
}

function forbiddenSupervisionFields(record: Readonly<object>): readonly string[] {
  return Object.keys(record).filter(field => field === "x" || field === "input");
}

export async function loadStudentRowsFile(
  rowsPath: string, options: { readonly checkGroupMetadata?: boolean } = {},
): Promise<readonly StudentGroup[]> {
  const records = parseJsonl(await readFile(rowsPath, "utf8")) as readonly (Record<string, unknown> & {
    readonly group_id: string;
    readonly sampleId: string;
    readonly sourceGroup: string;
    readonly stepId?: string;
    readonly targetRef?: string;
    readonly pendingRelationRef?: string | null;
    readonly candidateRef: string;
    readonly optionSemantics: string;
    readonly candidateKind: StudentCandidateRow["candidateKind"];
    readonly x: readonly number[];
    readonly missingMode?: unknown;
  })[];
  const groups = new Map<string, {
    readonly group_id: string;
    readonly sampleId: string;
    readonly requestRef: string;
    readonly stepId: string;
    readonly targetRef: string;
    readonly pendingRelationRef: string | null;
    readonly sourceGroup: string;
    readonly language: string;
    readonly adapterRef: string;
    readonly derivationFamily: string;
    readonly semanticStratum: string;
    readonly stepContextRef: string;
    readonly candidateGroupRef: string;
    readonly featureSchemaVersion: string;
    readonly encoderVersion: string;
    readonly partition: StudentGroup["partition"];
    readonly candidateEnumeration: StudentGroup["candidateEnumeration"];
    readonly coverageCursorRef: string;
    readonly evidenceRefs: readonly string[];
    readonly failureMode: string | null;
    candidates: StudentCandidateRow[];
  }>();
  for (const record of records) {
    if (record.schema !== UNIFIED_STUDENT_ROW_SCHEMA) {
      throw new UnifiedTrainDataError(`student row ${record.group_id} has a wrong schema`);
    }
    if (!record.group_id) throw new UnifiedTrainDataError("student row is missing group_id");
    const forbiddenFields = forbiddenStudentFields(record);
    if (forbiddenFields.length > 0) {
      throw new UnifiedTrainDataError(
        `student row ${record.group_id} carries forbidden field(s): ${forbiddenFields.join(", ")}`,
      );
    }
    if (!Array.isArray(record.x) || record.x.length !== 64) {
      throw new UnifiedTrainDataError(`student row ${record.group_id} does not carry x[64]`);
    }
    let group = groups.get(record.group_id);
    if (!group) {
      group = {
        group_id: record.group_id,
        sampleId: record.sampleId,
        requestRef: String(record.requestRef ?? ""),
        stepId: String(record.stepId ?? ""),
        targetRef: String(record.targetRef ?? ""),
        pendingRelationRef: record.pendingRelationRef === null
          ? null
          : record.pendingRelationRef === undefined
            ? null
            : String(record.pendingRelationRef),
        sourceGroup: record.sourceGroup,
        language: String(record.language ?? ""),
        adapterRef: String(record.adapterRef ?? ""),
        derivationFamily: String(record.derivationFamily ?? ""),
        semanticStratum: String(record.semanticStratum ?? ""),
        stepContextRef: String(record.stepContextRef ?? ""),
        candidateGroupRef: String(record.candidateGroupRef ?? ""),
        featureSchemaVersion: String(record.featureSchemaVersion ?? ""),
        encoderVersion: String(record.encoderVersion ?? ""),
        partition: record.partition as StudentGroup["partition"],
        candidateEnumeration:
          record.candidateEnumeration === "truncated" || record.candidateEnumeration === "enumeration_failed"
            ? record.candidateEnumeration
            : "complete",
        coverageCursorRef: String(record.coverageCursorRef ?? ""),
        evidenceRefs: Array.isArray(record.evidenceRefs) ? record.evidenceRefs as readonly string[] : [],
        failureMode: (record.failureMode ?? null) as string | null,
        candidates: [],
      };
      groups.set(record.group_id, group);
    }
    if (options.checkGroupMetadata && (record.partition !== group.partition
      || record.sourceGroup !== group.sourceGroup || record.sampleId !== group.sampleId
      || record.encoderVersion !== group.encoderVersion || record.candidateEnumeration !== group.candidateEnumeration
      || record.requestRef !== group.requestRef || record.stepId !== group.stepId || record.missingMode === undefined)) {
      throw new UnifiedTrainDataError(`student row ${record.group_id} candidate ${record.candidateRef} differs from its admitted group`);
    }
    // Historical compatibility path: derive missingMode from x's -1 slots.
    let missingMode: readonly EncoderMissingMode[];
    if (record.missingMode === undefined) {
      missingMode = record.x.flatMap((value, slotIndex): EncoderMissingMode[] =>
        value === -1
          ? [{
              block: `G${Math.floor(slotIndex / 8)}` as EncoderMissingMode["block"],
              fieldRef: `${record.candidateRef}:slot${slotIndex}`,
              reason: "not_requested" as const,
              slotIndex,
              fill: -1 as const,
            }]
          : []
      );
    } else {
      missingMode = record.missingMode as readonly EncoderMissingMode[];
      const check = validateMissingModeConsistency(record.x, missingMode);
      if (!check.ok) {
        throw new UnifiedTrainDataError(
          `student row ${record.group_id} candidate ${record.candidateRef} invalid missingMode: ${check.message}`,
        );
      }
    }
    group.candidates.push({
      candidateRef: record.candidateRef,
      optionSemantics: record.optionSemantics,
      candidateKind: record.candidateKind,
      input: record.x,
      missingMode,
    });
  }
  return [...groups.values()].map(group => ({ ...group, schema: "nnanything.unified.student-group.v1" })) as unknown as readonly StudentGroup[];
}

export async function loadSupervisionRowsFile(rowsPath: string): Promise<readonly SupervisionRow[]> {
  const records = parseJsonl(await readFile(rowsPath, "utf8")) as readonly SupervisionRow[];
  for (const record of records) {
    if (record.schema !== UNIFIED_SUPERVISION_ROW_SCHEMA) {
      throw new UnifiedTrainDataError(`supervision row ${record.group_id} has a wrong schema`);
    }
    if (!record.group_id) throw new UnifiedTrainDataError("supervision row is missing group_id");
    const forbiddenFields = forbiddenSupervisionFields(record);
    if (forbiddenFields.length > 0) {
      throw new UnifiedTrainDataError(
        `supervision row ${record.group_id} carries forbidden field(s): ${forbiddenFields.join(", ")}`,
      );
    }
  }
  return records;
}
