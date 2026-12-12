// CLI unified 64-slot training entry: `trainCliUnifiedCommandPolicy`.
//
// Route: cli / A / nnanything.unified-step.v1 / CLI encoder v1.
// Optimizer: full_batch_sgd, lr 0.01, 200 epochs, seed 20261104, xavier_uniform.
// Package and checkpoint are candidates and remain uncalibrated/not_applied.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type { EncodedCandidate, EncodedGroup } from "./group-loss.js";
import {
  CLI_ARCHITECTURE,
  CLI_ENCODER_VERSION,
  CLI_INPUT_SCHEMA,
  CLI_RAW_ENCODER_VERSION,
  CLI_ROUTE_DECISION_KIND,
  CLI_ROUTE_DOMAIN,
  CLI_SLOT_CONTRACT,
  assertCliEncodedRouteGroup,
  decodeCliRouteCandidateHead,
  encodeCliRawRouteGroup,
  encodeCliRouteGroup,
  type CliEncodedRouteGroup,
  type CliGateContext,
  type CliGoalStateObservation,
  type CliRawRouteGroupInput,
  type CliRouteCandidateInput,
} from "./cli-route-encoder.js";
import {
  forwardUnified,
  UNIFIED_PARAMETER_COUNTS,
  type UnifiedTensors,
} from "./unified-forward.js";
import {
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
  type UnifiedModelPackage,
  type UnifiedModelPackageResources,
} from "./unified-model-package.js";
import {
  createUnifiedTrainingCheckpoint,
  saveUnifiedTrainingCheckpointAtomicWithTiming,
  verifyUnifiedTrainingCheckpointReload,
  type UnifiedTrainingCheckpoint,
  type UnifiedTrainingCheckpointReloadReceipt,
} from "./unified-training-checkpoint.js";
import {
  UNIFIED_TRAIN_CONFIG_SCHEMA,
  runUnifiedTraining,
  verifyUnifiedTrainPackageReload,
  type UnifiedPackageReloadReceipt,
  type UnifiedTrainConfig,
  type UnifiedTrainReport,
} from "./unified-train-config.js";
import {
  addCheckpointIoTiming,
  addPackageReloadSeconds,
  emptyCheckpointIoTiming,
  monotonicSeconds,
  type UnifiedPersistedTiming,
  type UnifiedThisRunTiming,
} from "./unified-timing.js";
import { validateMissingModeConsistency } from "./unified-missing-mode.js";
import { validateMissingModeTable } from "./unified-thresholds.js";

const execFileAsync = promisify(execFile);

export const CLI_TRAIN_CONFIG_SCHEMA =
  "nnanything.cli-command-policy-unified.train-config.v1" as const;
export const CLI_STUDENT_ROW_SCHEMA =
  "nnanything.cli-command-policy-unified.student-row.v1" as const;
export const CLI_SUPERVISION_ROW_SCHEMA =
  "nnanything.cli-command-policy-unified.supervision-row.v1" as const;
export const CLI_SLOT_MAP_SCHEMA = "nnanything.cli.command-policy.slot-map.v1" as const;

export const CLI_LEARNING_RATE = 0.01;
export const CLI_MAX_EPOCHS = 200;
export const CLI_SEED = 20261104;
export const CLI_PARAMETER_COUNT = UNIFIED_PARAMETER_COUNTS.total;

export interface CliTrainResources {
  readonly thresholdsRef: string;
  readonly thresholdsSchema: "nnanything.feature-thresholds.v1";
  readonly missingModeTableRef: string;
  readonly missingModeSchema: "nnanything.unified.missing-mode.v1";
  readonly slotMapRef: string;
}

export type CliSupportedEncoderVersion =
  | typeof CLI_ENCODER_VERSION
  | typeof CLI_RAW_ENCODER_VERSION;

export interface CliTrainConfig {
  readonly schema: typeof CLI_TRAIN_CONFIG_SCHEMA;
  readonly route: {
    readonly domain: typeof CLI_ROUTE_DOMAIN;
    readonly decisionKind: typeof CLI_ROUTE_DECISION_KIND;
  };
  readonly inputSchema: typeof CLI_INPUT_SCHEMA;
  readonly encoderVersion: CliSupportedEncoderVersion;
  readonly architecture: typeof CLI_ARCHITECTURE;
  readonly optimizer: "full_batch_sgd";
  readonly learningRate: number;
  readonly maxEpochs: number;
  readonly seed: number;
  readonly init: "xavier_uniform";
  readonly resources: CliTrainResources;
  readonly modelId: string;
  readonly version: string;
}

export interface CliTrainingGroup extends CliEncodedRouteGroup {
  readonly sampleId: string;
  readonly sourceGroup: string;
  readonly partition: "TRAIN";
  readonly family: "model-semantic";
}

export interface PairableCliTrainingGroup {
  readonly groupRef: string;
  readonly gate: CliGateContext;
  readonly goalState: CliGoalStateObservation;
  readonly candidates: readonly CliRouteCandidateInput[];
  readonly allowedCandidateRefs: readonly string[];
  readonly sampleId: string;
  readonly sourceGroup: string;
  readonly partition: "TRAIN";
  readonly family: "model-semantic";
}

export interface CliPackageReloadReceipt extends UnifiedPackageReloadReceipt {
  readonly route: { readonly domain: string; readonly decisionKind: string };
  readonly encoderVersion: string;
  readonly resourcesMatch: boolean;
  readonly resourceFilesRead: boolean;
  readonly resourceContentValidated: boolean;
  readonly newProcessVerified: boolean;
}

export interface CliTrainReceipt {
  readonly packageOutPath: string;
  readonly checkpointOutPath: string;
  readonly packageReload: CliPackageReloadReceipt;
  readonly checkpointReload: UnifiedTrainingCheckpointReloadReceipt;
  readonly timing: UnifiedThisRunTiming;
  readonly parameterCount: typeof CLI_PARAMETER_COUNT;
  readonly calibration: "uncalibrated";
  readonly adoption: "not_applied";
}

export interface CliTrainResult {
  readonly report: UnifiedTrainReport;
  readonly package: UnifiedModelPackage;
  readonly checkpoint: UnifiedTrainingCheckpoint;
  readonly receipt: CliTrainReceipt;
}

export interface CliLegacyPairedBaseline {
  readonly contract: "cli.command-policy.v1";
  readonly heads: readonly string[];
  readonly wires: readonly string[];
  readonly weights: readonly (readonly number[])[];
  readonly calibration: "uncalibrated";
  readonly adoption: "not_applied";
}

export interface CliPairedComparisonSummary {
  readonly schema: "nnanything.cli-command-policy-unified.paired-summary.v1";
  readonly baselineContract: "cli.command-policy.v1";
  readonly baselineParameterCount: number;
  readonly unifiedParameterCount: typeof CLI_PARAMETER_COUNT;
  readonly groupCount: number;
  readonly comparableGroupCount: number;
  readonly topChoiceAgreementCount: number;
  readonly topChoiceAgreementRate: number | null;
  readonly rows: readonly { groupRef: string; unifiedChoice: string; baselineChoice: string | null }[];
}

export class CliTrainDataError extends Error {
  readonly code = "DATA_INVALID" as const;

  constructor(message: string) {
    super(message);
    this.name = "CliTrainDataError";
  }
}

export interface CliStudentRow {
  readonly schema: typeof CLI_STUDENT_ROW_SCHEMA;
  readonly groupRef: string;
  readonly sampleId: string;
  readonly sourceGroup: string;
  readonly partition: string;
  readonly family: string;
  readonly candidateRef: string;
  readonly candidateKind: string;
  readonly optionSemantics: string;
  readonly x: readonly number[];
  readonly missingMode: readonly unknown[];
}

export interface CliSupervisionRow {
  readonly schema: typeof CLI_SUPERVISION_ROW_SCHEMA;
  readonly groupRef: string;
  readonly sampleId: string;
  readonly sourceGroup: string;
  readonly partition: string;
  readonly family: string;
  readonly goldAllowedCandidateRefs: readonly string[];
  readonly trainingEligible: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CliTrainDataError(`${label} must be a non-empty string`);
  }
  return value;
}

export function validateCliTrainConfig(config: CliTrainConfig): void {
  if (config.schema !== CLI_TRAIN_CONFIG_SCHEMA) throw new TypeError("CLI train config schema mismatch");
  if (config.route.domain !== CLI_ROUTE_DOMAIN || config.route.decisionKind !== CLI_ROUTE_DECISION_KIND) {
    throw new TypeError(`CLI route must be ${CLI_ROUTE_DOMAIN}/${CLI_ROUTE_DECISION_KIND}`);
  }
  if (config.inputSchema !== CLI_INPUT_SCHEMA) throw new TypeError(`inputSchema must be ${CLI_INPUT_SCHEMA}`);
  if (
    config.encoderVersion !== CLI_ENCODER_VERSION
    && config.encoderVersion !== CLI_RAW_ENCODER_VERSION
  ) {
    throw new TypeError(`encoderVersion must be ${CLI_ENCODER_VERSION} or ${CLI_RAW_ENCODER_VERSION}`);
  }
  if (
    config.architecture.input !== 64
    || config.architecture.output !== 1
    || config.architecture.activation !== "relu"
    || config.architecture.hidden[0] !== 64
    || config.architecture.hidden[1] !== 64
  ) {
    throw new TypeError("CLI architecture must be 64/64x64/1 relu");
  }
  if (config.optimizer !== "full_batch_sgd") throw new TypeError("optimizer must be full_batch_sgd");
  if (config.learningRate !== CLI_LEARNING_RATE) throw new TypeError(`learningRate must be ${CLI_LEARNING_RATE}`);
  if (config.maxEpochs !== CLI_MAX_EPOCHS) throw new TypeError(`maxEpochs must be ${CLI_MAX_EPOCHS}`);
  if (config.seed !== CLI_SEED) throw new TypeError(`seed must be ${CLI_SEED}`);
  if (config.init !== "xavier_uniform") throw new TypeError("init must be xavier_uniform");
  if (typeof config.modelId !== "string" || config.modelId.length === 0) throw new TypeError("modelId must be non-empty");
  if (typeof config.version !== "string" || config.version.length === 0) throw new TypeError("version must be non-empty");
  if (config.resources.thresholdsSchema !== "nnanything.feature-thresholds.v1") {
    throw new TypeError("resources.thresholdsSchema must be nnanything.feature-thresholds.v1");
  }
  if (config.resources.missingModeSchema !== "nnanything.unified.missing-mode.v1") {
    throw new TypeError("resources.missingModeSchema must be nnanything.unified.missing-mode.v1");
  }
  for (const ref of [
    config.resources.thresholdsRef,
    config.resources.missingModeTableRef,
    config.resources.slotMapRef,
  ]) {
    if (typeof ref !== "string" || ref.length === 0) throw new TypeError("CLI resource refs must be non-empty");
  }
}

function buildUnifiedConfig(config: CliTrainConfig): UnifiedTrainConfig {
  return {
    schema: UNIFIED_TRAIN_CONFIG_SCHEMA,
    route: config.route,
    inputSchema: config.inputSchema,
    encoderVersion: config.encoderVersion,
    architecture: { input: 64, hidden: [64, 64], output: 1 },
    optimizer: config.optimizer,
    learningRate: config.learningRate,
    maxEpochs: config.maxEpochs,
    seed: config.seed,
    init: config.init,
    resources: config.resources,
    modelId: config.modelId,
    version: config.version,
  };
}

function toEncodedGroups(groups: readonly CliEncodedRouteGroup[], isRaw = false): readonly EncodedGroup[] {
  return groups.map(group => {
    assertCliEncodedRouteGroup(group, isRaw);
    const candidates: EncodedCandidate[] = group.candidates.map(candidate => ({
      candidateRef: candidate.candidateRef,
      input: candidate.input,
      optionSemantics: "select",
      candidateKind: "action",
    }));
    return {
      groupRef: group.groupRef,
      candidates,
      allowedCandidateRefs: group.allowedCandidateRefs,
    };
  });
}

function parseJsonl(text: string): unknown[] {
  return text.split("\n").filter(line => line.trim().length > 0).map(line => JSON.parse(line) as unknown);
}

export async function loadCliStudentGroupsFile(path: string): Promise<readonly {
  groupRef: string;
  sampleId: string;
  sourceGroup: string;
  partition: string;
  family: string;
  candidates: readonly { candidateRef: string; head: CliRouteCandidateInput["head"]; input: readonly number[] }[];
}[]> {
  const groups = new Map<string, {
    groupRef: string;
    sampleId: string;
    sourceGroup: string;
    partition: string;
    family: string;
    candidates: { candidateRef: string; head: CliRouteCandidateInput["head"]; input: readonly number[] }[];
  }>();
  for (const raw of parseJsonl(await readFile(path, "utf8"))) {
    if (!isRecord(raw) || raw.schema !== CLI_STUDENT_ROW_SCHEMA) {
      throw new CliTrainDataError("CLI student row has a wrong schema");
    }
    const groupRef = nonEmptyString(raw.groupRef, "student row groupRef");
    const sampleId = nonEmptyString(raw.sampleId, `student row ${groupRef} sampleId`);
    const sourceGroup = nonEmptyString(raw.sourceGroup, `student row ${groupRef} sourceGroup`);
    const partition = nonEmptyString(raw.partition, `student row ${groupRef} partition`);
    const family = nonEmptyString(raw.family, `student row ${groupRef} family`);
    if (raw.candidateKind !== "action" || raw.optionSemantics !== "select") {
      throw new CliTrainDataError(`student row ${groupRef} must be action/select`);
    }
    if (!Array.isArray(raw.x) || raw.x.length !== 64 || raw.x.some(value => typeof value !== "number" || !Number.isFinite(value))) {
      throw new CliTrainDataError(`student row ${groupRef} must carry finite x[64]`);
    }
    const check = validateMissingModeConsistency(raw.x as readonly number[], raw.missingMode);
    if (!check.ok) throw new CliTrainDataError(`student row ${groupRef} invalid missingMode: ${check.message}`);
    const candidateRef = nonEmptyString(raw.candidateRef, `student row ${groupRef} candidateRef`);
    let group = groups.get(groupRef);
    if (!group) {
      group = { groupRef, sampleId, sourceGroup, partition, family, candidates: [] };
      groups.set(groupRef, group);
    } else if (
      group.sampleId !== sampleId
      || group.sourceGroup !== sourceGroup
      || group.partition !== partition
      || group.family !== family
    ) {
      throw new CliTrainDataError(`student group ${groupRef} has inconsistent metadata`);
    }
    group.candidates.push({
      candidateRef,
      head: decodeCliRouteCandidateHead(raw.x as readonly number[], candidateRef),
      input: raw.x as readonly number[],
    });
  }
  return [...groups.values()];
}

export async function loadCliSupervisionRowsFile(path: string): Promise<readonly CliSupervisionRow[]> {
  const rows: CliSupervisionRow[] = [];
  const seen = new Set<string>();
  for (const raw of parseJsonl(await readFile(path, "utf8"))) {
    if (!isRecord(raw) || raw.schema !== CLI_SUPERVISION_ROW_SCHEMA) {
      throw new CliTrainDataError("CLI supervision row has a wrong schema");
    }
    const groupRef = nonEmptyString(raw.groupRef, "supervision row groupRef");
    if (seen.has(groupRef)) throw new CliTrainDataError(`duplicate supervision for ${groupRef}`);
    seen.add(groupRef);
    if (!Array.isArray(raw.goldAllowedCandidateRefs) || raw.goldAllowedCandidateRefs.length === 0 || raw.goldAllowedCandidateRefs.some(ref => typeof ref !== "string")) {
      throw new CliTrainDataError(`supervision row ${groupRef} must carry non-empty allowed refs`);
    }
    if (raw.trainingEligible !== true) throw new CliTrainDataError(`supervision row ${groupRef} is not training-eligible`);
    rows.push({
      schema: CLI_SUPERVISION_ROW_SCHEMA,
      groupRef,
      sampleId: nonEmptyString(raw.sampleId, `supervision row ${groupRef} sampleId`),
      sourceGroup: nonEmptyString(raw.sourceGroup, `supervision row ${groupRef} sourceGroup`),
      partition: nonEmptyString(raw.partition, `supervision row ${groupRef} partition`),
      family: nonEmptyString(raw.family, `supervision row ${groupRef} family`),
      goldAllowedCandidateRefs: raw.goldAllowedCandidateRefs as readonly string[],
      trainingEligible: true,
    });
  }
  return rows;
}

function buildGroupsFromRows(
  students: Awaited<ReturnType<typeof loadCliStudentGroupsFile>>,
  supervision: readonly CliSupervisionRow[],
): readonly CliEncodedRouteGroup[] {
  const byGroup = new Map(supervision.map(row => [row.groupRef, row]));
  const result: CliEncodedRouteGroup[] = [];
  for (const student of students) {
    const gold = byGroup.get(student.groupRef);
    if (!gold) throw new CliTrainDataError(`missing supervision for ${student.groupRef}`);
    if (
      gold.sampleId !== student.sampleId
      || gold.sourceGroup !== student.sourceGroup
      || gold.partition !== student.partition
      || gold.family !== student.family
    ) {
      throw new CliTrainDataError(`student/supervision metadata mismatch for ${student.groupRef}`);
    }
    if (student.partition !== "TRAIN" || gold.partition !== "TRAIN" || student.family !== "model-semantic" || gold.family !== "model-semantic") {
      throw new CliTrainDataError(`group ${student.groupRef} must be TRAIN/model-semantic`);
    }
    const group: CliEncodedRouteGroup = {
      groupRef: student.groupRef,
      candidates: student.candidates.map(candidate => ({
        candidateRef: candidate.candidateRef,
        head: candidate.head,
        candidateKind: "action" as const,
        optionSemantics: "select" as const,
        input: candidate.input,
      })),
      allowedCandidateRefs: [...gold.goldAllowedCandidateRefs],
    };
    assertCliEncodedRouteGroup(group);
    result.push(group);
  }
  for (const row of supervision) {
    if (!students.some(student => student.groupRef === row.groupRef)) {
      throw new CliTrainDataError(`orphan supervision row for ${row.groupRef}`);
    }
  }
  return result;
}

function assertSlotMap(raw: unknown): void {
  if (!isRecord(raw) || raw.schema !== CLI_SLOT_MAP_SCHEMA) {
    throw new CliTrainDataError("CLI slot map resource schema mismatch");
  }
  if (
    raw.route !== `${CLI_ROUTE_DOMAIN}/${CLI_ROUTE_DECISION_KIND}`
    || (raw.encoderVersion !== CLI_ENCODER_VERSION && raw.encoderVersion !== CLI_RAW_ENCODER_VERSION)
  ) {
    throw new CliTrainDataError("CLI slot map route/encoder mismatch");
  }
  if (!Array.isArray(raw.slots) || raw.slots.length !== CLI_SLOT_CONTRACT.length) {
    throw new CliTrainDataError(`CLI slot map must contain ${CLI_SLOT_CONTRACT.length} slots`);
  }
  for (let slot = 0; slot < CLI_SLOT_CONTRACT.length; slot += 1) {
    const expected = CLI_SLOT_CONTRACT[slot];
    const actual = raw.slots[slot];
    if (expected === undefined || !isRecord(actual)) {
      throw new CliTrainDataError(`CLI slot map is missing entry ${slot}`);
    }
    if (
      actual.slot !== slot
      || actual.field !== expected.field
      || actual.kind !== expected.kind
      || (expected.constant !== undefined && actual.constant !== expected.constant)
      || (expected.constant === undefined && Object.hasOwn(actual, "constant"))
    ) {
      throw new CliTrainDataError(`CLI slot map entry ${slot} disagrees with the encoder contract`);
    }
  }
}

async function readJsonResource(path: string, label: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    throw new CliTrainDataError(`${label} resource is unreadable: ${message}`);
  }
}

export async function validateCliResourceContent(
  resources: UnifiedModelPackageResources,
  baseDir: string,
): Promise<void> {
  if (resources.thresholdsSchema !== "nnanything.feature-thresholds.v1") {
    throw new CliTrainDataError("thresholds resource schema mismatch");
  }
  if (resources.missingModeSchema !== "nnanything.unified.missing-mode.v1") {
    throw new CliTrainDataError("missing-mode resource schema mismatch");
  }
  if (typeof resources.slotMapRef !== "string" || resources.slotMapRef.length === 0) {
    throw new CliTrainDataError("CLI slot map resource ref must be non-empty");
  }
  const thresholds = await readJsonResource(resolve(baseDir, resources.thresholdsRef), "thresholds");
  if (!isRecord(thresholds) || thresholds.schema !== "nnanything.feature-thresholds.v1") {
    throw new CliTrainDataError("thresholds resource content schema mismatch");
  }
  if (thresholds.route !== undefined && thresholds.route !== "cli/A") {
    throw new CliTrainDataError("thresholds resource route must be cli/A");
  }
  if (
    thresholds.encoderVersion !== undefined
    && thresholds.encoderVersion !== CLI_ENCODER_VERSION
    && thresholds.encoderVersion !== CLI_RAW_ENCODER_VERSION
  ) {
    throw new CliTrainDataError("thresholds resource encoderVersion mismatch");
  }
  try {
    validateMissingModeTable(await readJsonResource(resolve(baseDir, resources.missingModeTableRef), "missing-mode"));
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    throw new CliTrainDataError(`missing-mode resource content is invalid: ${message}`);
  }
  assertSlotMap(await readJsonResource(resolve(baseDir, resources.slotMapRef), "slot-map"));
}

function tensorsMatch(left: UnifiedTensors, right: UnifiedTensors): boolean {
  for (const key of ["W1", "b1", "W2", "b2", "W3", "b3"] as const) {
    if (left[key].length !== right[key].length) return false;
    for (let index = 0; index < left[key].length; index += 1) {
      if (left[key][index] !== right[key][index]) return false;
    }
  }
  return true;
}

async function verifyPackageInNewProcess(packagePath: string): Promise<{
  tensors: UnifiedTensors;
  resourceContentValidated: boolean;
}> {
  const loaderUrl = new URL("./unified-model-package.js", import.meta.url).href;
  const validatorUrl = new URL("./cli-unified-training-entry.js", import.meta.url).href;
  const script = `
import { loadUnifiedModelPackageFromFile } from ${JSON.stringify(loaderUrl)};
import { validateCliResourceContent } from ${JSON.stringify(validatorUrl)};
import { dirname } from "node:path";
const resolved = ${JSON.stringify(resolve(packagePath))};
const loaded = await loadUnifiedModelPackageFromFile(resolved);
await validateCliResourceContent(loaded.package.resources, dirname(resolved));
process.stdout.write(JSON.stringify({ tensors: loaded.package.tensors, resourceContentValidated: true }));
`;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(String(stdout)) as { tensors: UnifiedTensors; resourceContentValidated: boolean };
}

async function verifyCheckpointInNewProcess(
  checkpointPath: string,
  expected: UnifiedTrainingCheckpoint,
): Promise<UnifiedTrainingCheckpointReloadReceipt> {
  const loaderUrl = new URL("./unified-training-checkpoint.js", import.meta.url).href;
  const script = `
import { loadUnifiedTrainingCheckpointFromFile } from ${JSON.stringify(loaderUrl)};
const loaded = await loadUnifiedTrainingCheckpointFromFile(${JSON.stringify(resolve(checkpointPath))});
process.stdout.write(JSON.stringify({ completedEpochs: loaded.completedEpochs, epochRecordCount: loaded.epochRecords.length, tensors: loaded.tensors }));
`;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const loaded = JSON.parse(String(stdout)) as {
    completedEpochs: number;
    epochRecordCount: number;
    tensors: UnifiedTensors;
  };
  if (
    !tensorsMatch(expected.tensors, loaded.tensors)
    || loaded.completedEpochs !== expected.completedEpochs
    || loaded.epochRecordCount !== expected.epochRecords.length
  ) {
    throw new CliTrainDataError("new-process checkpoint reload differs from the saved checkpoint");
  }
  return {
    checkpointPath: resolve(checkpointPath),
    tensorsMatch: true,
    completedEpochs: loaded.completedEpochs,
    epochRecordCount: loaded.epochRecordCount,
  };
}

export async function trainCliUnifiedCommandPolicy(options: {
  readonly config: CliTrainConfig;
  readonly groups?: readonly PairableCliTrainingGroup[];
  readonly studentRowsPath?: string;
  readonly supervisionRowsPath?: string;
  readonly packageOutPath: string;
  readonly checkpointOutPath: string;
}): Promise<CliTrainResult> {
  const commandStartedNs = process.hrtime.bigint();
  validateCliTrainConfig(options.config);
  const packageDir = dirname(resolve(options.packageOutPath));
  await validateCliResourceContent(options.config.resources, packageDir);

  const validationStartedNs = process.hrtime.bigint();
  let encodedGroups: readonly CliEncodedRouteGroup[];
  if (options.groups !== undefined) {
    if (options.studentRowsPath !== undefined || options.supervisionRowsPath !== undefined) {
      throw new CliTrainDataError("provide groups or row paths, not both");
    }
    encodedGroups = options.groups.map(group => {
      if (group.partition !== "TRAIN" || group.family !== "model-semantic") {
        throw new CliTrainDataError(`group ${group.groupRef} must be TRAIN/model-semantic`);
      }
      nonEmptyString(group.sampleId, "sampleId");
      nonEmptyString(group.sourceGroup, "sourceGroup");
      return options.config.encoderVersion === CLI_RAW_ENCODER_VERSION
        ? encodeCliRawRouteGroup(group as unknown as CliRawRouteGroupInput)
        : encodeCliRouteGroup(group);
    });
  } else {
    if (options.studentRowsPath === undefined || options.supervisionRowsPath === undefined) {
      throw new CliTrainDataError("studentRowsPath and supervisionRowsPath are both required");
    }
    encodedGroups = buildGroupsFromRows(
      await loadCliStudentGroupsFile(options.studentRowsPath),
      await loadCliSupervisionRowsFile(options.supervisionRowsPath),
    );
  }
  if (encodedGroups.length === 0) throw new CliTrainDataError("no trainable groups");
  const isRaw = options.config.encoderVersion === CLI_RAW_ENCODER_VERSION;
  const groups = toEncodedGroups(encodedGroups, isRaw);
  const dataValidationSeconds = monotonicSeconds(validationStartedNs);

  const trainConfig = buildUnifiedConfig(options.config);
  const trained = runUnifiedTraining(groups, trainConfig);
  if (trained.report.status !== "completed") {
    throw new CliTrainDataError(`training did not complete: ${trained.report.stopReason}`);
  }
  const packageSaveStartedNs = process.hrtime.bigint();
  const pkg = createUnifiedModelPackage({
    modelId: options.config.modelId,
    version: options.config.version,
    route: options.config.route,
    encoderVersion: options.config.encoderVersion,
    tensors: trained.tensors,
    resources: options.config.resources,
    fixedStages: [options.config.encoderVersion],
    calibration: "uncalibrated",
    adoption: "not_applied",
  });
  const packageOutPath = await saveUnifiedModelPackageAtomic(options.packageOutPath, pkg);
  let checkpointIo = addCheckpointIoTiming(emptyCheckpointIoTiming(), {
    serializeSeconds: monotonicSeconds(packageSaveStartedNs),
    atomicReplaceSeconds: 0,
    packageReloadSeconds: 0,
    totalSeconds: monotonicSeconds(packageSaveStartedNs),
  });

  const processedRows = groups.reduce(
    (sum, group) => sum + group.candidates.length * trained.report.completedEpochs,
    0,
  );
  const persistedTiming: UnifiedPersistedTiming = {
    cumulative: {
      loadSeconds: 0,
      dataValidationSeconds,
      optimizationSeconds: trained.timing.optimizationSeconds,
      checkpointIoSecs: checkpointIo,
      totalWallSeconds: monotonicSeconds(commandStartedNs),
      optimizerSteps: trained.report.completedEpochs,
      processedRows,
    },
    timingCutPoint: {
      committedOptimizerSteps: trained.report.completedEpochs,
      committedProcessedRows: processedRows,
      reason: trained.report.status === "completed" ? "epoch_commit" : "paused",
    },
  };
  const checkpoint = createUnifiedTrainingCheckpoint({
    config: trainConfig,
    completedEpochs: trained.report.completedEpochs,
    epochRecords: trained.report.epochs,
    violations: trained.report.violations,
    tensors: trained.tensors,
    timing: persistedTiming,
  });
  const savedCheckpoint = await saveUnifiedTrainingCheckpointAtomicWithTiming(
    options.checkpointOutPath,
    checkpoint,
  );
  checkpointIo = addCheckpointIoTiming(checkpointIo, savedCheckpoint.io);

  const packageReloadStartedNs = process.hrtime.bigint();
  const unifiedReload = await verifyUnifiedTrainPackageReload(packageOutPath, pkg);
  const loaded = await loadUnifiedModelPackageFromFile(packageOutPath);
  await validateCliResourceContent(loaded.package.resources, dirname(loaded.packagePath));
  const freshPackage = await verifyPackageInNewProcess(packageOutPath);
  if (!tensorsMatch(pkg.tensors, freshPackage.tensors) || !freshPackage.resourceContentValidated) {
    throw new CliTrainDataError("new-process package reload differs from the saved package");
  }
  const resourcesMatch = JSON.stringify(loaded.package.resources) === JSON.stringify(pkg.resources);
  if (!resourcesMatch) throw new CliTrainDataError("reloaded package resources differ from the saved package");
  checkpointIo = addPackageReloadSeconds(checkpointIo, monotonicSeconds(packageReloadStartedNs));

  const checkpointReload = await verifyUnifiedTrainingCheckpointReload(savedCheckpoint.checkpointPath, checkpoint);
  const freshCheckpoint = await verifyCheckpointInNewProcess(savedCheckpoint.checkpointPath, checkpoint);
  if (
    freshCheckpoint.tensorsMatch !== checkpointReload.tensorsMatch
    || freshCheckpoint.completedEpochs !== checkpointReload.completedEpochs
    || freshCheckpoint.epochRecordCount !== checkpointReload.epochRecordCount
  ) {
    throw new CliTrainDataError("checkpoint reload differs between same-process and new-process checks");
  }

  const optimizationSeconds = trained.timing.optimizationSeconds;
  const timing: UnifiedThisRunTiming = {
    loadSeconds: 0,
    dataValidationSeconds,
    optimizationSeconds,
    checkpointIoSecs: checkpointIo,
    evaluationSeconds: null,
    totalWallSeconds: monotonicSeconds(commandStartedNs),
    attemptOptimizerSteps: trained.report.completedEpochs,
    attemptProcessedRows: processedRows,
    completedOptimizerSteps: trained.report.completedEpochs,
    completedProcessedRows: processedRows,
    rowsPerSecond: optimizationSeconds > 0 ? processedRows / optimizationSeconds : null,
    throughputDenominator: optimizationSeconds > 0 ? "optimizationSeconds" : null,
  };

  return {
    report: trained.report,
    package: pkg,
    checkpoint,
    receipt: {
      packageOutPath,
      checkpointOutPath: savedCheckpoint.checkpointPath,
      packageReload: {
        ...unifiedReload,
        route: { ...loaded.package.route },
        encoderVersion: loaded.package.encoderVersion,
        resourcesMatch,
        resourceFilesRead: true,
        resourceContentValidated: freshPackage.resourceContentValidated,
        newProcessVerified: true,
      },
      checkpointReload,
      timing,
      parameterCount: CLI_PARAMETER_COUNT,
      calibration: "uncalibrated",
      adoption: "not_applied",
    },
  };
}

export function summarizeCliPairedComparison(input: {
  readonly groups: readonly CliEncodedRouteGroup[];
  readonly tensors: UnifiedTensors;
  readonly baseline: CliLegacyPairedBaseline;
  readonly legacyFeaturesByGroup: Readonly<Record<string, readonly number[]>>;
}): CliPairedComparisonSummary {
  if (input.baseline.contract !== "cli.command-policy.v1") {
    throw new TypeError("paired baseline must be cli.command-policy.v1");
  }
  const rows = input.baseline.weights.length;
  const columns = input.baseline.weights[0]?.length ?? 0;
  if (rows !== input.baseline.heads.length || columns !== input.baseline.wires.length) {
    throw new TypeError("paired baseline weights and named dimensions disagree");
  }
  if (!input.baseline.weights.every(row => row.length === columns && row.every(Number.isFinite))) {
    throw new TypeError("paired baseline weights must be finite");
  }
  let comparable = 0;
  let agreements = 0;
  const comparisonRows: { groupRef: string; unifiedChoice: string; baselineChoice: string | null }[] = [];
  for (const group of input.groups) {
    assertCliEncodedRouteGroup(group);
    let unifiedIndex = 0;
    let unifiedScore = -Infinity;
    for (let index = 0; index < group.candidates.length; index += 1) {
      const candidate = group.candidates[index];
      if (candidate === undefined) continue;
      const score = forwardUnified(candidate.input, input.tensors).score;
      if (score > unifiedScore) {
        unifiedScore = score;
        unifiedIndex = index;
      }
    }
    const unifiedHead = group.candidates[unifiedIndex]!.head;
    const features = input.legacyFeaturesByGroup[group.groupRef];
    let baselineHead: string | null = null;
    if (features !== undefined) {
      if (features.length !== columns || !features.every(Number.isFinite)) {
        throw new TypeError(`legacy features for ${group.groupRef} must match baseline wires`);
      }
      const scores = input.baseline.weights.map(row => row.reduce((sum, weight, index) => sum + weight * features[index]!, 0));
      let selected = 0;
      for (let i = 1; i < scores.length; i++) if (scores[i]! > scores[selected]!) selected = i;
      baselineHead = input.baseline.heads[selected]!;
      comparable += 1;
      if (unifiedHead === baselineHead) agreements += 1;
    }
    comparisonRows.push({ groupRef: group.groupRef, unifiedChoice: unifiedHead, baselineChoice: baselineHead });
  }
  const baselineParameterCount = input.baseline.weights.reduce((sum, row) => sum + row.length, 0);
  return {
    schema: "nnanything.cli-command-policy-unified.paired-summary.v1",
    baselineContract: "cli.command-policy.v1",
    baselineParameterCount,
    unifiedParameterCount: CLI_PARAMETER_COUNT,
    groupCount: input.groups.length,
    comparableGroupCount: comparable,
    topChoiceAgreementCount: agreements,
    topChoiceAgreementRate: comparable > 0 ? agreements / comparable : null,
    rows: comparisonRows,
  };
}
