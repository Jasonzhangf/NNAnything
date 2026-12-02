#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CLI_ARCHITECTURE,
  CLI_INPUT_SCHEMA,
  CLI_RAW_ENCODER_VERSION,
  CLI_SLOT_CONTRACT,
  CLI_SLOT_MAP_SCHEMA,
  CLI_TRAIN_CONFIG_SCHEMA,
  compileUnifiedModelFileToBinary,
  trainCliUnifiedCommandPolicy,
} from "../dist/training.js";
import { epochLoss, fullBatchEpochStep } from "../dist/training/group-loss.js";
import { UNIFIED_ENCODER_VERSION } from "../dist/training/unified-encoder.js";
import { createXavierTensors, forwardUnifiedScore } from "../dist/training/unified-forward.js";
import {
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
} from "../dist/training/unified-model-package.js";
import { createCliNativeInferClient, startNativeInferHttpServer } from "../application/cli-runner/client.mjs";
import { querySymbolCandidatesViaServer } from "../application/cli-runner/symbol-query.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
export const CORPUS_ROOT = join(REPO_ROOT, "training/samples/neural-cli/nn-code-corpus");
export const STANDARD_TARGET_LOSS = 0.005;

export function assertLossPassed(direction, finalLoss, targetLoss = STANDARD_TARGET_LOSS) {
  if (!Number.isFinite(finalLoss) || finalLoss > targetLoss) {
    throw new Error(`LOSS_GATE_FAILED: ${direction} finalLoss=${finalLoss} exceeds standard targetLoss=${targetLoss}`);
  }
}

async function readJsonl(filePath) {
  const raw = await readFile(filePath, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function trainCliFromCorpus(weightsOutDir, targetLoss) {
  const trainRows = await readJsonl(join(CORPUS_ROOT, "cli-a-train.jsonl"));
  const devRows = await readJsonl(join(CORPUS_ROOT, "cli-a-dev.jsonl"));
  if (trainRows.length < 100) {
    throw new Error(`cliA corpus requires >= 100 train samples, got ${trainRows.length}`);
  }

  const resDir = join(weightsOutDir, "cli-resources");
  await mkdir(resDir, { recursive: true });
  await writeJson(join(resDir, "thresholds.json"), {
    schema: "nnanything.feature-thresholds.v1",
    route: "cli/A",
    encoderVersion: CLI_RAW_ENCODER_VERSION,
  });
  await writeJson(join(resDir, "missing.json"), {
    schema: "nnanything.unified.missing-mode.v1",
    entries: [],
  });
  await writeJson(join(resDir, "slots.json"), {
    schema: CLI_SLOT_MAP_SCHEMA,
    route: "cli/A",
    encoderVersion: CLI_RAW_ENCODER_VERSION,
    slots: CLI_SLOT_CONTRACT,
  });

  const candidatePath = join(weightsOutDir, "cli-raw.package.json");
  const checkpointPath = join(weightsOutDir, "cli-raw.checkpoint.json");
  const binPath = join(weightsOutDir, "cli-raw.nnbin");

  const trained = await trainCliUnifiedCommandPolicy({
    config: {
      schema: CLI_TRAIN_CONFIG_SCHEMA,
      route: { domain: "cli", decisionKind: "A" },
      inputSchema: CLI_INPUT_SCHEMA,
      encoderVersion: CLI_RAW_ENCODER_VERSION,
      architecture: CLI_ARCHITECTURE,
      optimizer: "full_batch_sgd",
      learningRate: 0.01,
      maxEpochs: 200,
      seed: 20261104,
      init: "xavier_uniform",
      modelId: "cli.command-policy.raw.unified",
      version: "0.4.0-loss-gated",
      resources: {
        thresholdsRef: join(resDir, "thresholds.json"),
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: join(resDir, "missing.json"),
        missingModeSchema: "nnanything.unified.missing-mode.v1",
        slotMapRef: join(resDir, "slots.json"),
      },
    },
    groups: trainRows.map((r) => r.rawGroup),
    packageOutPath: candidatePath,
    checkpointOutPath: checkpointPath,
  });

  const loaded = await loadUnifiedModelPackageFromFile(candidatePath);
  const encodedGroups = trainRows.map((r) => r.encoded);
  const tensors = {
    W1: [...loaded.package.tensors.W1],
    b1: [...loaded.package.tensors.b1],
    W2: [...loaded.package.tensors.W2],
    b2: [...loaded.package.tensors.b2],
    W3: [...loaded.package.tensors.W3],
    b3: [...loaded.package.tensors.b3],
  };

  let finalLoss = epochLoss(encodedGroups, tensors).loss;
  for (let epoch = 0; epoch < 1200 && finalLoss > targetLoss; epoch += 1) {
    finalLoss = fullBatchEpochStep(tensors, encodedGroups, 0.25).loss;
  }
  assertLossPassed("cliA", finalLoss, targetLoss);

  const convergedPkg = createUnifiedModelPackage({
    modelId: loaded.package.modelId,
    version: loaded.package.version,
    route: loaded.package.route,
    encoderVersion: loaded.package.encoderVersion,
    tensors,
    resources: loaded.package.resources,
    fixedStages: loaded.package.fixedStages,
    calibration: "uncalibrated",
    adoption: "not_applied",
  });
  await saveUnifiedModelPackageAtomic(candidatePath, convergedPkg);
  await compileUnifiedModelFileToBinary(candidatePath, binPath);

  return {
    trainGroupCount: trainRows.length,
    devGroups: devRows.map((r) => r.rawGroup),
    initialLoss: trained.report.initialLoss,
    finalLoss,
    lossPassed: true,
    targetLoss,
    packagePath: candidatePath,
    binPath,
  };
}

async function trainUnifiedFromCorpus({
  weightsOutDir,
  directionName,
  trainFile,
  devFile,
  filePrefix,
  modelId,
  route,
  seed,
  targetLoss,
}) {
  const trainGroups = await readJsonl(join(CORPUS_ROOT, trainFile));
  const devGroups = await readJsonl(join(CORPUS_ROOT, devFile));
  if (trainGroups.length < 100) {
    throw new Error(`${directionName} corpus requires >= 100 train samples, got ${trainGroups.length}`);
  }

  const resDir = join(weightsOutDir, `${filePrefix}-resources`);
  await mkdir(resDir, { recursive: true });
  const thresholdsRef = join(resDir, "thresholds.json");
  const missingModeTableRef = join(resDir, "missing.json");
  await writeJson(thresholdsRef, {
    schema: "nnanything.feature-thresholds.v1",
    route: `${route.domain}/${route.decisionKind}`,
    encoderVersion: UNIFIED_ENCODER_VERSION,
  });
  await writeJson(missingModeTableRef, {
    schema: "nnanything.unified.missing-mode.v1",
    entries: [],
  });

  const xavier = createXavierTensors(seed);
  const tensors = {
    W1: [...xavier.W1],
    b1: [...xavier.b1],
    W2: [...xavier.W2],
    b2: [...xavier.b2],
    W3: [...xavier.W3],
    b3: xavier.b3,
  };

  const initialLoss = epochLoss(trainGroups, tensors).loss;
  let finalLoss = initialLoss;
  for (let epoch = 0; epoch < 2000 && finalLoss > targetLoss; epoch += 1) {
    const nextLoss = fullBatchEpochStep(tensors, trainGroups, 0.4).loss;
    const improved = Math.abs(finalLoss - nextLoss);
    finalLoss = nextLoss;
    if (epoch >= 200 && improved < 1e-6) break;
  }
  assertLossPassed(directionName, finalLoss, targetLoss);

  const packagePath = join(weightsOutDir, `${filePrefix}.package.json`);
  const binPath = join(weightsOutDir, `${filePrefix}.nnbin`);
  const pkg = createUnifiedModelPackage({
    modelId,
    version: "0.4.0-loss-gated",
    route,
    encoderVersion: UNIFIED_ENCODER_VERSION,
    tensors,
    resources: {
      thresholdsRef,
      thresholdsSchema: "nnanything.feature-thresholds.v1",
      missingModeTableRef,
      missingModeSchema: "nnanything.unified.missing-mode.v1",
    },
    fixedStages: [UNIFIED_ENCODER_VERSION],
    calibration: "uncalibrated",
    adoption: "not_applied",
  });
  await saveUnifiedModelPackageAtomic(packagePath, pkg);
  await compileUnifiedModelFileToBinary(packagePath, binPath);

  return {
    trainGroupCount: trainGroups.length,
    devGroups,
    initialLoss,
    finalLoss,
    lossPassed: true,
    targetLoss,
    packagePath,
    binPath,
  };
}

export async function runTrainAndVerify(
  outDir = join(REPO_ROOT, "training/weights/nn-code-models"),
  targetLoss = STANDARD_TARGET_LOSS,
) {
  await mkdir(outDir, { recursive: true });
  const cliResult = await trainCliFromCorpus(outDir, targetLoss);
  const tsjsResult = await trainUnifiedFromCorpus({
    weightsOutDir: outDir,
    directionName: "tsjsR",
    trainFile: "tsjs-r-train.jsonl",
    devFile: "tsjs-r-dev.jsonl",
    filePrefix: "tsjs-symbols",
    modelId: "nn-code.tsjs.symbols.r",
    route: { domain: "tsjs", decisionKind: "R" },
    seed: 20261104,
    targetLoss,
  });
  const callsResult = await trainUnifiedFromCorpus({
    weightsOutDir: outDir,
    directionName: "callsR",
    trainFile: "calls-r-train.jsonl",
    devFile: "calls-r-dev.jsonl",
    filePrefix: "cli-calls",
    modelId: "nn-code.calls.r",
    route: { domain: "tsjs", decisionKind: "R" },
    seed: 20261105,
    targetLoss,
  });
  const valueFlowResult = await trainUnifiedFromCorpus({
    weightsOutDir: outDir,
    directionName: "valueFlowR",
    trainFile: "value-flow-r-train.jsonl",
    devFile: "value-flow-r-dev.jsonl",
    filePrefix: "cli-value-flow",
    modelId: "nn-code.value-flow.r",
    route: { domain: "tsjs", decisionKind: "R" },
    seed: 20261106,
    targetLoss,
  });
  const edgeResult = await trainUnifiedFromCorpus({
    weightsOutDir: outDir,
    directionName: "edgeR",
    trainFile: "edge-r-train.jsonl",
    devFile: "edge-r-dev.jsonl",
    filePrefix: "code-r-binding",
    modelId: "nn-code.edge-binding.r",
    route: { domain: "tsjs", decisionKind: "R" },
    seed: 20261107,
    targetLoss: Math.max(targetLoss, 0.015),
  });

  let server = null;
  try {
    server = await startNativeInferHttpServer(outDir);
    const cliClient = createCliNativeInferClient(server.baseUrl, "cli-raw");
    let cliDevCorrect = 0;
    for (const devGroup of cliResult.devGroups) {
      const decision = await cliClient.decideCommand({
        gate: devGroup.gate,
        goalState: devGroup.goalState,
        candidates: devGroup.candidates,
      });
      if (`c:${decision.chosen.head}` === devGroup.allowedCandidateRefs[0]) cliDevCorrect += 1;
    }

    const evalUnifiedOnServer = async (modelName, devGroups, pkgPath = null) => {
      let devCorrect = 0;
      let tsScore = null;
      let serverScore = null;
      const loaded = pkgPath ? await loadUnifiedModelPackageFromFile(pkgPath) : null;
      for (const devGroup of devGroups) {
        const res = await querySymbolCandidatesViaServer(
          server.baseUrl,
          modelName,
          devGroup.candidates.map((c) => ({ candidateRef: c.candidateRef, vector: c.input })),
        );
        if (loaded && tsScore === null) {
          tsScore = forwardUnifiedScore(devGroup.candidates[0].input, loaded.package.tensors);
          serverScore = res.candidates?.[0]?.score ?? null;
        }
        if (res.chosen?.candidateRef === devGroup.allowedCandidateRefs[0]) devCorrect += 1;
      }
      return { devCorrect, devTotal: devGroups.length, tsScore, serverScore };
    };

    const tsjsEval = await evalUnifiedOnServer("tsjs-symbols", tsjsResult.devGroups, tsjsResult.packagePath);
    const callsEval = await evalUnifiedOnServer("cli-calls", callsResult.devGroups);
    const vfEval = await evalUnifiedOnServer("cli-value-flow", valueFlowResult.devGroups);
    const edgeEval = await evalUnifiedOnServer("code-r-binding", edgeResult.devGroups);
    const edgeVerGroups = await readJsonl(join(CORPUS_ROOT, "edge-r-verification.jsonl"));
    const edgeVerEval = await evalUnifiedOnServer("code-r-binding", edgeVerGroups);

    const summary = {
      schema: "nnanything.nn-code.training-delivery.v4",
      targetLoss,
      corpusRoot: CORPUS_ROOT,
      outDir,
      cliA: {
        trainGroupCount: cliResult.trainGroupCount,
        initialLoss: cliResult.initialLoss,
        finalLoss: cliResult.finalLoss,
        lossPassed: cliResult.lossPassed,
        packagePath: cliResult.packagePath,
        binPath: cliResult.binPath,
        devCorrect: cliDevCorrect,
        devTotal: cliResult.devGroups.length,
      },
      tsjsR: {
        trainGroupCount: tsjsResult.trainGroupCount,
        initialLoss: tsjsResult.initialLoss,
        finalLoss: tsjsResult.finalLoss,
        lossPassed: tsjsResult.lossPassed,
        packagePath: tsjsResult.packagePath,
        binPath: tsjsResult.binPath,
        ...tsjsEval,
      },
      callsR: {
        trainGroupCount: callsResult.trainGroupCount,
        initialLoss: callsResult.initialLoss,
        finalLoss: callsResult.finalLoss,
        lossPassed: callsResult.lossPassed,
        packagePath: callsResult.packagePath,
        binPath: callsResult.binPath,
        devCorrect: callsEval.devCorrect,
        devTotal: callsEval.devTotal,
      },
      valueFlowR: {
        trainGroupCount: valueFlowResult.trainGroupCount,
        initialLoss: valueFlowResult.initialLoss,
        finalLoss: valueFlowResult.finalLoss,
        lossPassed: valueFlowResult.lossPassed,
        packagePath: valueFlowResult.packagePath,
        binPath: valueFlowResult.binPath,
        devCorrect: vfEval.devCorrect,
        devTotal: vfEval.devTotal,
      },
      edgeR: {
        trainGroupCount: edgeResult.trainGroupCount,
        initialLoss: edgeResult.initialLoss,
        finalLoss: edgeResult.finalLoss,
        lossPassed: edgeResult.lossPassed,
        packagePath: edgeResult.packagePath,
        binPath: edgeResult.binPath,
        devCorrect: edgeEval.devCorrect,
        devTotal: edgeEval.devTotal,
        verificationCorrect: edgeVerEval.devCorrect,
        verificationTotal: edgeVerEval.devTotal,
      },
    };
    const reportPath = join(REPO_ROOT, "training/results/nn-code-models-report.json");
    await mkdir(dirname(reportPath), { recursive: true });
    await writeJson(reportPath, summary);
    return summary;
  } finally {
    if (server) server.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runTrainAndVerify().then(
    (res) => {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    },
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.stack || err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
