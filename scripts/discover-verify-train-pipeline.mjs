#!/usr/bin/env node
/**
 * Standard 6-stage table-driven training pipeline for nn-code discover-verify (cli/A).
 * Stages: fsm-check -> prepare -> validate-data -> warmstart -> evaluate -> package
 */
import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { enabledDiscoverVerifyOperations } = await import(join(rootDir, "dist/filters/discover-verify-fsm-op.js"));
const { loadLiteralSearchPackage } = await import(join(rootDir, "dist/training/literal-search-package.js"));
const { forwardUnifiedScore } = await import(join(rootDir, "dist/training/unified-forward.js"));
const { runStandardRunnerCli } = await import(join(rootDir, "dist/training/l2-standard-runner.js"));

const argv = process.argv.slice(2);
let runDir = null;
let stage = "all";
let targetModelDir = null;
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--run-dir" && argv[i + 1]) runDir = resolve(argv[++i]);
  else if (argv[i] === "--stage" && argv[i + 1]) stage = argv[++i];
  else if (argv[i] === "--package-dir" && argv[i + 1]) targetModelDir = resolve(argv[++i]);
}
if (!runDir) {
  console.error("Usage: node scripts/discover-verify-train-pipeline.mjs --run-dir <dir> [--stage all|fsm-check|validate-data|warmstart|evaluate|package] [--package-dir <dir>]");
  process.exit(2);
}

const shouldRun = name => stage === "all" || stage === name;

if (shouldRun("fsm-check")) {
  // Stage 1: Verify the unique FSM table yields >= 2 enabled ops across key states.
  const probes = [
    { coverage: "unknown", matches: "unknown", semanticVerify: false },
    { coverage: "unknown", matches: "unknown", semanticVerify: true, bridgeStepRemaining: true },
    { coverage: "unknown", matches: "unknown", semanticVerify: true, anchorKnown: true, scopeReadyForVerify: true, bridgeStepRemaining: true },
    { coverage: "complete", matches: "some", semanticVerify: true, verifyStatus: "achieved", verifyScopeClosureComplete: true },
    { coverage: "unknown", matches: "unknown", semanticVerify: true, verifyStatus: "incomplete", verifyUnrecoverableGap: true, bridgeStepRemaining: true },
  ];
  for (const obs of probes) {
    const enabled = enabledDiscoverVerifyOperations(obs).filter(e => e.enabled);
    assert.ok(enabled.length >= 2, `FSM state must enable >= 2 actions: ${JSON.stringify(obs)}`);
  }
  console.log("[stage 1: fsm-check] PASS");
}

if (shouldRun("validate-data")) {
  const code = await runStandardRunnerCli(["validate-data", "--config", join(runDir, "validate-config.json")]);
  assert.equal(code, 0, "validate-data failed");
  console.log("[stage 3: validate-data] PASS");
}

if (shouldRun("warmstart")) {
  const code = await runStandardRunnerCli(["warmstart", "--config", join(runDir, "warmstart-config.json")]);
  assert.equal(code, 0, "warmstart failed");
  console.log("[stage 4: warmstart] PASS");
}

if (shouldRun("evaluate")) {
  const pkgPath = join(runDir, "candidate-out/candidate.json");
  const loaded = await loadLiteralSearchPackage(pkgPath);
  const evalSplit = async name => {
    const jsonl = async f => (await readFile(join(runDir, name, f), "utf8")).trim().split("\n").map(JSON.parse);
    const students = Object.groupBy(await jsonl("student.jsonl"), r => r.group_id);
    const supervision = await jsonl("supervision.jsonl");
    const rows = supervision.map(item => {
      const scores = students[item.group_id].map(r => ({
        action: r.optionSemantics, score: forwardUnifiedScore(r.x, loaded.tensors), ref: r.candidateRef,
      }));
      const sorted = [...scores].sort((a, b) => b.score - a.score);
      const selected = scores.every(s => Number.isFinite(s.score)) && sorted[0].score > sorted[1].score ? sorted[0] : null;
      const pass = selected !== null && item.goldAllowedCandidateRefs.includes(selected.ref);
      return { group: item.group_id, expected: item.goldAllowedCandidateRefs[0], selected: selected?.action ?? null, pass };
    });
    const failed = rows.filter(r => !r.pass);
    assert.equal(failed.length, 0, `${name} evaluation failed: ${JSON.stringify(failed)}`);
    return { total: rows.length, passed: rows.length };
  };
  const summary = {
    modelId: loaded.modelId,
    version: loaded.version,
    train: await evalSplit("train"),
    dev: await evalSplit("dev"),
    verification: await evalSplit("verification"),
  };
  console.log("[stage 5: evaluate] PASS", JSON.stringify(summary));
}

if (shouldRun("package")) {
  if (!targetModelDir) {
    console.log("[stage 6: package] SKIPPED (pass --package-dir <dir> to emit self-contained candidate)");
  } else {
    await mkdir(targetModelDir, { recursive: true });
    for (const res of ["slotMap.json", "thresholds.json", "missingModeTable.json"]) {
      await cp(join(runDir, res), join(targetModelDir, res));
    }
    const raw = JSON.parse(await readFile(join(runDir, "candidate-out/candidate.json"), "utf8"));
    raw.resources = {
      ...raw.resources,
      thresholdsRef: "thresholds.json",
      missingModeTableRef: "missingModeTable.json",
      slotMapRef: "slotMap.json",
    };
    await writeFile(join(targetModelDir, "candidate.json"), JSON.stringify(raw, null, 2) + "\n");
    await loadLiteralSearchPackage(join(targetModelDir, "candidate.json"));
    console.log("[stage 6: package] PASS", targetModelDir);
  }
}
