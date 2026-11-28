import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  compileUnifiedModelFileToBinary,
} from "../dist/training.js";
import {
  encodeUnifiedCandidateGroup,
  UNIFIED_ENCODER_VERSION,
  UNIFIED_INPUT_SCHEMA,
} from "../dist/training/unified-encoder.js";
import { forwardUnifiedScore, createXavierTensors } from "../dist/training/unified-forward.js";
import {
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
} from "../dist/training/unified-model-package.js";
import {
  querySymbolCandidatesViaServer,
  startNativeInferHttpServer,
} from "../application/cli-runner/symbol-query.mjs";

const SAVED_TSJS_CANDIDATE =
  "/Volumes/extension/playground/nnanything-runs/gcm-cli-3-tsjs-unknown-warmstart-20261127/out/candidate/candidate-package.json";

async function fileExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

test("application/cli-runner queries TS/JS symbol-table candidates via shared nn-infer server", async () => {
  const root = await mkdtemp(join(tmpdir(), "cli-symbol-query-"));
  let server = null;
  try {
    let packagePath = SAVED_TSJS_CANDIDATE;
    if (!(await fileExists(packagePath))) {
      const resDir = join(root, "res");
      await mkdir(resDir, { recursive: true });
      await writeFile(join(resDir, "thresholds.json"), JSON.stringify({
        schema: "nnanything.feature-thresholds.v1",
        buckets: {},
      }));
      await writeFile(join(resDir, "missing.json"), JSON.stringify({
        schema: "nnanything.unified.missing-mode.v1",
        entries: [],
      }));
      packagePath = join(root, "tsjs-r.package.json");
      const pkg = createUnifiedModelPackage({
        modelId: "nn-code.tsjs.symbols.r",
        version: "0.0.1-fixture",
        route: { domain: "tsjs", decisionKind: "R" },
        encoderVersion: UNIFIED_ENCODER_VERSION,
        tensors: createXavierTensors(20261104),
        resources: {
          thresholdsRef: join(resDir, "thresholds.json"),
          thresholdsSchema: "nnanything.feature-thresholds.v1",
          missingModeTableRef: join(resDir, "missing.json"),
          missingModeSchema: "nnanything.unified.missing-mode.v1",
        },
        fixedStages: [UNIFIED_ENCODER_VERSION],
        calibration: "uncalibrated",
        adoption: "not_applied",
      });
      await saveUnifiedModelPackageAtomic(packagePath, pkg);
    }

    const binDir = join(root, "models");
    await mkdir(binDir, { recursive: true });
    const binPath = join(binDir, "tsjs-symbols.nnbin");
    await compileUnifiedModelFileToBinary(packagePath, binPath);
    const loaded = await loadUnifiedModelPackageFromFile(packagePath);

    const stepContext = {
      inputSchema: UNIFIED_INPUT_SCHEMA,
      route: { domain: "tsjs", decisionKind: "R" },
      requestId: "req:symbol-query-test",
      sampleId: "symbol-query-test",
      stepId: "step-0",
      goal: {
        kind: "verify",
        targetRef: "decl:sources/src/factory.ts#top:createStepper",
        satisfactionThreshold: { state: "known", value: 100, evidenceRefs: ["ev:goal"] },
        constraints: [],
        requestedDeclaration: {
          declarationRef: "decl:sources/src/factory.ts#top:createStepper",
          moduleRef: "module:sources/src/factory.ts",
          name: "createStepper",
          role: "export",
          kind: "function",
          evidenceRefs: ["ev:decl"],
        },
      },
      state: {
        facts: [],
        conflicts: [],
        evidence: [{
          evidenceRef: "ev:read:entry",
          typeStep: "receipt",
          scopeRef: "module:sources/src/entry.ts",
          observedRevision: 1,
          resultRef: null,
        }],
        objectRefs: ["module:sources/src/entry.ts"],
      },
      action: {
        previousActionRef: null,
        receiptRef: null,
        outcome: "unknown",
      },
      evaluation: {
        conditionStates: [],
      },
      skills: [{
        skillRef: "skill:relation.judge",
        skillKey: "relation.judge",
        contractVersion: "1",
        semanticClass: "verify",
        parameterSchema: {
          schemaVersion: "1",
          parameters: [],
        },
        capabilities: ["judge"],
        effects: ["read_only"],
        executorRef: "exec:judge",
        ordering: "unordered",
      }],
      executionPolicy: {
        allowedEffects: ["read_only"],
      },
      candidateGroup: {
        candidateGroupRef: "cg:symbol-query-test",
        enumeration: "complete",
        candidates: [
          {
            candidateRef: "c:judge:true",
            candidateKind: "action",
            skillRef: "skill:relation.judge",
            optionSemantics: "judge=true",
            arguments: [],
            parameterProjection: [],
            evidenceRefs: ["ev:read:entry"],
            bindingProjection: {
              symbolRef: "sym:createStepper",
              callSiteRef: "call:entry.ts@1:1",
              role: "import",
              bindingMode: "bound",
              resolution: {
                status: "resolved",
                declarationRef: "decl:sources/src/factory.ts#top:createStepper",
                moduleRef: "module:sources/src/factory.ts",
                evidenceRefs: ["ev:decl"],
              },
              declarationRefs: [{
                declarationRef: "decl:sources/src/factory.ts#top:createStepper",
                moduleRef: "module:sources/src/factory.ts",
                name: "createStepper",
                role: "export",
                kind: "function",
                evidenceRefs: ["ev:decl"],
              }],
              scopeRef: "module:sources/src/entry.ts",
              evidenceRefs: ["ev:decl"],
            },
          },
          {
            candidateRef: "c:judge:false",
            candidateKind: "action",
            skillRef: "skill:relation.judge",
            optionSemantics: "judge=false",
            arguments: [],
            parameterProjection: [],
            evidenceRefs: ["ev:read:entry"],
          },
          {
            candidateRef: "c:judge:unknown",
            candidateKind: "action",
            skillRef: "skill:relation.judge",
            optionSemantics: "judge=unknown",
            arguments: [],
            parameterProjection: [],
            evidenceRefs: [],
          },
        ],
      },
      bindingProjections: [],
    };

    const encoded = encodeUnifiedCandidateGroup(stepContext);
    const tsScores = encoded.map((c) => ({
      candidateRef: c.candidateRef,
      score: forwardUnifiedScore(c.vector, loaded.package.tensors),
    }));
    const tsBest = tsScores.reduce((a, b) => (b.score > a.score ? b : a));

    server = await startNativeInferHttpServer(binDir);
    const res = await querySymbolCandidatesViaServer(
      server.baseUrl,
      "tsjs-symbols",
      encoded.map((c) => ({ candidateRef: c.candidateRef, vector: c.vector })),
    );

    assert.equal(res.chosen.candidateRef, tsBest.candidateRef);
    for (let i = 0; i < tsScores.length; i += 1) {
      assert.ok(Math.abs(res.candidates[i].score - tsScores[i].score) < 1e-12);
    }
  } finally {
    if (server) server.close();
    await rm(root, { recursive: true, force: true });
  }
});
