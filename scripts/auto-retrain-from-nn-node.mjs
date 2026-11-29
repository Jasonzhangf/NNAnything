#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { compileUnifiedModelFileToBinary } from "../dist/training.js";
import { epochLoss, fullBatchEpochStep } from "../dist/training/group-loss.js";
import { forwardUnifiedScore } from "../dist/training/unified-forward.js";
import {
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
} from "../dist/training/unified-model-package.js";
import { assertLossPassed, CORPUS_ROOT, STANDARD_TARGET_LOSS } from "./train-nn-code-models.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

async function readJsonl(filePath) {
  try {
    const raw = await readFile(filePath, "utf8");
    return raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

async function writeJsonl(filePath, rows) {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function predictGroup(group, tensors) {
  let bestRef = group.candidates[0].candidateRef;
  let bestScore = forwardUnifiedScore(group.candidates[0].input, tensors);
  for (let i = 1; i < group.candidates.length; i += 1) {
    const s = forwardUnifiedScore(group.candidates[i].input, tensors);
    if (s > bestScore) {
      bestScore = s;
      bestRef = group.candidates[i].candidateRef;
    }
  }
  return bestRef;
}

/**
 * Collects and filters labeled failure/replay candidate groups from ~/.nn-node/samples/candidates.jsonl.
 * Rows are grouped by runId and admitted only if they have finite 64-dim vectors and an explicit goldLabel.
 */
export function filterCollectedSamples(rows, targetDirection = "tsjsR") {
  const byGroup = new Map();
  for (const row of rows) {
    if (row?.schema !== "nnanything.nn-code.replay-candidate.v1") continue;
    if (!Array.isArray(row.x) || row.x.length !== 64 || !row.x.every(Number.isFinite)) continue;
    if (typeof row.runId !== "string" || typeof row.candidateRef !== "string") continue;
    if (typeof row.modelRoute === "string" && row.modelRoute !== targetDirection) continue;
    if (!row.modelRoute && targetDirection === "tsjsR" && row.language !== "typescript" && row.language !== "javascript" && row.language !== "python" && row.language !== "cpp" && row.language !== "rust") {
      continue;
    }
    const groupKey = typeof row.groupId === "string" && row.groupId.length > 0 ? row.groupId : row.runId;
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, []);
    byGroup.get(groupKey).push(row);
  }

  const admitted = [];
  let skippedUnlabeled = 0;
  for (const [groupKey, cands] of byGroup.entries()) {
    const goldRow = cands.find((c) => typeof c.goldLabel === "string" && c.goldLabel.length > 0 && c.trainingEligible === true);
    if (!goldRow) {
      skippedUnlabeled += 1;
      continue;
    }
    admitted.push({
      groupRef: `nn-node:${groupKey}`,
      candidates: cands.map((c) => ({
        candidateRef: c.candidateRef,
        input: c.x,
        optionSemantics: c.candidateRef,
        candidateKind: "action",
      })),
      allowedCandidateRefs: [goldRow.goldLabel],
    });
  }
  return { admitted, skippedUnlabeled };
}

export async function runAutoRetrainPipeline({
  nnNodeHome = process.env.NN_CODE_HOME || join(homedir(), ".nn-node"),
  corpusRoot = CORPUS_ROOT,
  modelsDir = join(REPO_ROOT, "training/weights/nn-code-models"),
  stagingDir = join(REPO_ROOT, "training/weights/nn-code-models-candidate"),
  reportOutPath = join(REPO_ROOT, "training/results/nn-code-auto-retrain-report.json"),
  targetDirection = "tsjsR",
  targetLoss = STANDARD_TARGET_LOSS,
  notifyCollab = false,
  designOwner = "NNAnything.Alice",
} = {}) {
  const isEdge = targetDirection === "edgeR";
  const modelPrefix = isEdge ? "code-r-binding" : "tsjs-symbols";
  const corpusPrefix = isEdge ? "edge-r" : "tsjs-r";
  const samplePoolPath = join(nnNodeHome, "samples", "candidates.jsonl");
  const rawRows = await readJsonl(samplePoolPath);
  const { admitted, skippedUnlabeled } = filterCollectedSamples(rawRows, targetDirection);

  const trainPath = join(corpusRoot, `${corpusPrefix}-train.jsonl`);
  const devPath = join(corpusRoot, `${corpusPrefix}-dev.jsonl`);
  const baseTrain = await readJsonl(trainPath);
  const devGroups = await readJsonl(devPath);
  const basePkgPath = join(modelsDir, `${modelPrefix}.package.json`);
  const baseBinPath = join(modelsDir, `${modelPrefix}.nnbin`);
  const baseLoaded = await loadUnifiedModelPackageFromFile(basePkgPath);

  if (admitted.length === 0) {
    const report = {
      schema: "nnanything.nn-code.auto-retrain-report.v1",
      status: "NO_NEW_ELIGIBLE_SAMPLES",
      samplePoolPath,
      rawRowCount: rawRows.length,
      admittedGroupCount: 0,
      skippedUnlabeled,
      regressed: [],
      promoted: false,
    };
    await mkdir(dirname(reportOutPath), { recursive: true });
    await writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    return report;
  }

  const existingIds = new Set(baseTrain.map((g) => g.groupRef));
  const newGroups = admitted.filter((g) => !existingIds.has(g.groupRef));
  const mergedTrain = [...baseTrain, ...newGroups];

  const tensors = {
    W1: [...baseLoaded.package.tensors.W1],
    b1: [...baseLoaded.package.tensors.b1],
    W2: [...baseLoaded.package.tensors.W2],
    b2: [...baseLoaded.package.tensors.b2],
    W3: [...baseLoaded.package.tensors.W3],
    b3: baseLoaded.package.tensors.b3,
  };

  const initialLoss = epochLoss(mergedTrain, tensors).loss;
  let finalLoss = initialLoss;
  for (let epoch = 0; epoch < 800 && finalLoss > targetLoss; epoch += 1) {
    finalLoss = fullBatchEpochStep(tensors, mergedTrain, 0.2).loss;
  }

  let lossError = null;
  try {
    assertLossPassed("tsjsR-retrain", finalLoss, targetLoss);
  } catch (err) {
    lossError = err instanceof Error ? err.message : String(err);
  }

  const regressed = [];
  for (const g of devGroups) {
    const before = predictGroup(g, baseLoaded.package.tensors);
    const after = predictGroup(g, tensors);
    const expected = g.allowedCandidateRefs[0];
    if (before === expected && after !== expected) {
      regressed.push({ groupRef: g.groupRef, expected, before, after });
    }
  }
  const newSampleFailures = [];
  for (const g of newGroups) {
    const after = predictGroup(g, tensors);
    const expected = g.allowedCandidateRefs[0];
    if (after !== expected) {
      newSampleFailures.push({ groupRef: g.groupRef, expected, after });
    }
  }

  const hasRegression = lossError !== null || regressed.length > 0 || newSampleFailures.length > 0;

  if (hasRegression) {
    const report = {
      schema: "nnanything.nn-code.auto-retrain-report.v1",
      status: "REGRESSION_ESCALATED",
      designOwner,
      samplePoolPath,
      admittedGroupCount: admitted.length,
      newGroupCount: newGroups.length,
      initialLoss,
      finalLoss,
      targetLoss,
      lossError,
      regressed,
      newSampleFailures,
      promoted: false,
    };
    await mkdir(dirname(reportOutPath), { recursive: true });
    await writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    if (notifyCollab) {
      spawnSync(
        "collab",
        [
          "sendmessage",
          "--unknown-sender",
          "--to",
          designOwner,
          "--message",
          `[nn-code auto-retrain regression] loss=${finalLoss}, regressed=${regressed.length}, newFailures=${newSampleFailures.length}. Report: ${reportOutPath}`,
        ],
        { stdio: "ignore" },
      );
    }
    return report;
  }

  // Promote: zero regressions and loss <= targetLoss
  await mkdir(stagingDir, { recursive: true });
  const candPkgPath = join(stagingDir, `${modelPrefix}.package.json`);
  const candBinPath = join(stagingDir, `${modelPrefix}.nnbin`);
  const nextPkg = createUnifiedModelPackage({
    modelId: baseLoaded.package.modelId,
    version: `${baseLoaded.package.version}+retrain-${Date.now()}`,
    route: baseLoaded.package.route,
    encoderVersion: baseLoaded.package.encoderVersion,
    tensors,
    resources: baseLoaded.package.resources,
    fixedStages: baseLoaded.package.fixedStages,
    calibration: "uncalibrated",
    adoption: "not_applied",
  });
  await saveUnifiedModelPackageAtomic(candPkgPath, nextPkg);
  await compileUnifiedModelFileToBinary(candPkgPath, candBinPath);

  await writeJsonl(trainPath, mergedTrain);
  await copyFile(candPkgPath, basePkgPath);
  await copyFile(candBinPath, baseBinPath);

  const report = {
    schema: "nnanything.nn-code.auto-retrain-report.v1",
    status: "PROMOTED_NO_REGRESSION",
    samplePoolPath,
    admittedGroupCount: admitted.length,
    newGroupCount: newGroups.length,
    totalTrainGroups: mergedTrain.length,
    initialLoss,
    finalLoss,
    targetLoss,
    regressed: [],
    newSampleFailures: [],
    promoted: true,
    promotedPackagePath: basePkgPath,
    promotedBinPath: baseBinPath,
  };
  await mkdir(dirname(reportOutPath), { recursive: true });
  await writeFile(reportOutPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const notifyCollab = process.argv.includes("--notify-collab");
  runAutoRetrainPipeline({ notifyCollab }).then(
    (res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      if (res.status === "REGRESSION_ESCALATED") process.exitCode = 2;
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
