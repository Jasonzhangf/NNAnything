import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import {
  CLI_ARCHITECTURE, CLI_ENCODER_VERSION, CLI_INPUT_SCHEMA, CLI_SLOT_CONTRACT,
  CLI_STAGE0_HEADS, assertCliEncodedRouteGroup, encodeCliRouteGroup,
  trainCliUnifiedCommandPolicy, CLI_TRAIN_CONFIG_SCHEMA, CLI_SLOT_MAP_SCHEMA,
  summarizeCliPairedComparison,
} from "../dist/training.js";
import { createCliFilesystemSandbox } from "../dist/adapters/cli/filesystem-sandbox.js";
import { createXavierTensors, forwardUnified } from "../dist/training/unified-forward.js";

const exec = promisify(execFile);
const heads = [...CLI_STAGE0_HEADS, "find", "rg", "grep"];
const gate = { requestSchema: CLI_INPUT_SCHEMA, allowedSandboxScopeRef: "sandbox", candidateGroupEnumerationComplete: true, unassessedScopeCount: 0 };
const observed = { requestedHead: "pwd", nativeSearchTool: "none", followUpRead: false, goalStateObservationComplete: true };
function group(head, extra = {}) {
  return {
    groupRef: head, gate, goalState: { ...observed, requestedHead: CLI_STAGE0_HEADS.includes(head) ? head : null, nativeSearchTool: CLI_STAGE0_HEADS.includes(head) ? "none" : head, goalStateObservationComplete: CLI_STAGE0_HEADS.includes(head) },
    candidates: heads.map(head => ({ candidateRef: head, candidateKind: "action", optionSemantics: "select", scopeRef: "sandbox", head, parameterSlotsComplete: true, priorAttempted: false, priorFailure: false })),
    allowedCandidateRefs: [head], sampleId: head, sourceGroup: "engineering-sandbox", partition: "TRAIN", family: "model-semantic", ...extra,
  };
}
async function resources(dir) {
  await mkdir(dir, { recursive: true });
  const files = {
    "thresholds.json": { schema: "nnanything.feature-thresholds.v1", route: "cli/A", encoderVersion: CLI_ENCODER_VERSION },
    "missing.json": { schema: "nnanything.unified.missing-mode.v1", entries: [] },
    "slots.json": { schema: CLI_SLOT_MAP_SCHEMA, route: "cli/A", encoderVersion: CLI_ENCODER_VERSION, slots: CLI_SLOT_CONTRACT },
  };
  for (const [name, value] of Object.entries(files)) await writeFile(join(dir, name), JSON.stringify(value));
}
function config() {
  return { schema: CLI_TRAIN_CONFIG_SCHEMA, route: { domain: "cli", decisionKind: "A" }, inputSchema: CLI_INPUT_SCHEMA,
    encoderVersion: CLI_ENCODER_VERSION, architecture: CLI_ARCHITECTURE, optimizer: "full_batch_sgd", learningRate: 0.01,
    maxEpochs: 200, seed: 20261104, init: "xavier_uniform", modelId: "cli-unified-engineering", version: "0.0.1",
    resources: { thresholdsRef: "thresholds.json", thresholdsSchema: "nnanything.feature-thresholds.v1", missingModeTableRef: "missing.json", missingModeSchema: "nnanything.unified.missing-mode.v1", slotMapRef: "slots.json" } };
}

test("CLI 64-slot missing observations remain distinct; incomplete gates reject", () => {
  assert.equal(CLI_SLOT_CONTRACT.length, 64);
  const known = encodeCliRouteGroup(group("pwd"));
  const missing = encodeCliRouteGroup(group("pwd", { goalState: { requestedHead: null, nativeSearchTool: null, followUpRead: null, goalStateObservationComplete: false } }));
  assert.notDeepEqual(known.candidates[0].input, missing.candidates[0].input);
  const x = missing.candidates[0].input;
  assert.deepEqual(x.slice(22, 32), Array(10).fill(1));
  assert.deepEqual(x.slice(35, 38), [1, 1, 1]);
  assert.equal(x[39], 1);
  assert.throws(() => encodeCliRouteGroup(group("pwd", { goalState: { ...observed, followUpRead: null } })), /requires/);
  assertCliEncodedRouteGroup(missing);
  for (const patch of [{ allowedSandboxScopeRef: null }, { candidateGroupEnumerationComplete: null }, { candidateGroupEnumerationComplete: false }, { unassessedScopeCount: null }, { unassessedScopeCount: 1 }, { requestSchema: "wrong" }]) {
    assert.throws(() => encodeCliRouteGroup(group("pwd", { gate: { ...gate, ...patch } })));
  }
  const outside = group("pwd");
  outside.candidates[0].scopeRef = "outside";
  assert.throws(() => encodeCliRouteGroup(outside), /outside allowed scope/);
  const unmeasured = group("pwd");
  unmeasured.candidates[0].priorFailure = null;
  assert.throws(() => encodeCliRouteGroup(unmeasured), /not measured/);
  const corrupt = structuredClone(known);
  corrupt.candidates[0].input[22] = 0.25;
  assert.throws(() => assertCliEncodedRouteGroup(corrupt), /must be 0 or 1/);
  assert.equal(new Set(["find", "rg", "grep"].map(head => encodeCliRouteGroup(group(head)).candidates.find(c => c.candidateRef === head).input[55])).size, 3);
});

test("paired comparison compares semantic heads when candidate refs differ", () => {
  const source = group("pwd");
  const pwd = source.candidates.find(candidate => candidate.head === "pwd");
  const encoded = encodeCliRouteGroup({
    ...source,
    candidates: [{ ...pwd, candidateRef: "c:pwd" }],
    allowedCandidateRefs: ["c:pwd"],
  });
  const baseline = {
    contract: "cli.command-policy.v1",
    heads: ["pwd"],
    wires: ["bias"],
    weights: [[1]],
    calibration: "uncalibrated",
    adoption: "not_applied",
  };
  const paired = summarizeCliPairedComparison({
    groups: [encoded],
    tensors: createXavierTensors(7),
    baseline,
    legacyFeaturesByGroup: { pwd: [1] },
  });

  assert.equal(paired.topChoiceAgreementCount, 1);
  assert.equal(encoded.candidates[0].candidateRef, "c:pwd");
  assert.equal(encoded.candidates[0].head, "pwd");
  assert.equal(paired.rows[0].unifiedChoice, "pwd");
  assert.equal(paired.rows[0].baselineChoice, "pwd");
  const mismatched = structuredClone(encoded);
  mismatched.candidates[0].head = "cd";
  assert.throws(() => assertCliEncodedRouteGroup(mismatched), /head disagrees/);
});

test("real sandbox Stage 0 and native find/rg/grep groups fit, persist and reload in fresh processes", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nn-cli-unified-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = process.env.CLI_UNIFIED_EVIDENCE_DIR ? resolve(process.env.CLI_UNIFIED_EVIDENCE_DIR) : join(root, "model");
  await resources(output);
  const receipts = [];
  const sandboxes = [];
  t.after(async () => { for (const sandbox of sandboxes) await sandbox.cleanup(); });
  async function sandboxFor(scenarioId, commandSearchCapabilities) {
    const sandbox = await createCliFilesystemSandbox({ root, ownerGrantedEffects: ["filesystem.write"],
      recipe: { scenarioId, entries: [{ path: "scan", kind: "directory" }, { path: "scan/hit.txt", kind: "file", contents: "needle\nsecond\n" }],
        sessions: [{ id: "s", cwd: ".", grantedEffects: ["filesystem.read", "process.exec", "session.write"] }] },
      ...(commandSearchCapabilities ? { commandSearchCapabilities } : {}) });
    sandboxes.push(sandbox);
    return sandbox;
  }
  const sandbox = await sandboxFor("stage0");
  const session = sandbox.bindSession("s");
  const directory = await sandbox.bindDirectory(session, "scan");
  const sessionCwd = sandbox.getSession(session).cwd;
  const base = sandbox.bindPath(session, sessionCwd);
  const file = sandbox.bindPath(session, join(sessionCwd, "scan", "hit.txt"));
  const calls = [
    ["pwd", { operation: "cwd.get", parameters: { session } }],
    ["ls", { operation: "directory.list", parameters: { session, directory } }],
    ["path.resolve", { operation: "path.resolve", parameters: { base, input: "scan/hit.txt" } }],
    ["path.relative", { operation: "path.relative", parameters: { from: base, to: file } }],
    ["path.parts", { operation: "path.parts", parameters: { path: file } }],
    ["entry.inspect", { operation: "entry.inspect", parameters: { ref: file, followSymlinks: false } }],
    ["cd", { operation: "cwd.set", parameters: { session, directory } }],
  ];
  for (const [head, call] of calls) {
    const receipt = await sandbox.execute(call);
    assert.equal(receipt.status, "succeeded", `${head}: ${JSON.stringify(receipt)}`);
    receipts.push({ head, receipt });
  }
  assert.equal(sandbox.getSession(session).cwd, join(sandbox.scenarioRoot, "scan"));
  const rgPath = (await exec("/usr/bin/which", ["rg"])).stdout.trim();
  for (const tool of ["find", "rg", "grep"]) {
    const native = await sandboxFor(`native-${tool}`, { rg: tool === "rg" ? rgPath : null, find: tool === "find" ? "/usr/bin/find" : null, grep: tool === "grep" ? "/usr/bin/grep" : null, grepFlavor: tool === "grep" ? "bsd" : "unprobed" });
    const s = native.bindSession("s");
    const d = await native.bindDirectory(s, "scan");
    const receipt = await native.execute({ operation: tool === "find" ? "directory.search.entries" : "directory.search.content",
      parameters: { session: s, directory: d, fileFilter: null, ignorePolicy: "no_ignore", ...(tool === "find" ? {} : { queryLiteral: "needle" }) } });
    assert.equal(receipt.status, "succeeded", JSON.stringify(receipt));
    assert.equal(receipt.execution.observation.coverage, "complete");
    assert.deepEqual(receipt.execution.observation.matchedEntries, ["hit.txt"]);
    assert.match(receipt.execution.observation.toolUsed, new RegExp(tool));
    receipts.push({ head: tool, receipt });
  }
  // Fixed typed request engineering fixtures. Control cases have no executor;
  // native-tool flags are observed harness capability requests, never post-hoc gold.
  const groups = heads.map(head => group(head));
  groups.push(group("entry.inspect", { groupRef: "follow-up-read", goalState: { ...observed, requestedHead: "entry.inspect", followUpRead: true } }));
  const options = { config: config(), groups, packageOutPath: join(output, "candidate.json"), checkpointOutPath: join(output, "checkpoint.json") };
  await assert.rejects(trainCliUnifiedCommandPolicy({ ...options, groups: [group("pwd", { partition: "VERIFY" })] }), /TRAIN/);
  await assert.rejects(access(options.packageOutPath));
  const result = await trainCliUnifiedCommandPolicy(options);
  assert.equal(result.receipt.parameterCount, 8385);
  assert.equal(result.report.status, "completed");
  assert.equal(result.report.completedEpochs, 200);
  assert.ok(result.report.finalLoss < result.report.initialLoss);
  assert.notDeepEqual(result.package.tensors, createXavierTensors(20261104));
  assert.equal(result.package.calibration, "uncalibrated");
  assert.equal(result.package.adoption, "not_applied");
  assert.equal(result.receipt.packageReload.newProcessVerified, true);
  assert.equal(result.receipt.checkpointReload.tensorsMatch, true);
  const encoded = groups.map(encodeCliRouteGroup);
  const loader = new URL("../dist/training/unified-model-package.js", import.meta.url).href;
  const forward = new URL("../dist/training/unified-forward.js", import.meta.url).href;
  const inputsPath = join(output, "inputs.json");
  await writeFile(inputsPath, JSON.stringify(encoded));
  const script = `import {readFile} from 'node:fs/promises'; import {loadUnifiedModelPackageFromFile} from ${JSON.stringify(loader)}; import {forwardUnified} from ${JSON.stringify(forward)}; const p=await loadUnifiedModelPackageFromFile(process.argv[1]); const groups=JSON.parse(await readFile(process.argv[2],'utf8')); process.stdout.write(JSON.stringify(groups.map(g=>g.candidates.map(c=>forwardUnified(c.input,p.package.tensors).score))));`;
  const fresh = await exec(process.execPath, ["--input-type=module", "-e", script, options.packageOutPath, inputsPath]);
  const scores = encoded.map(g => g.candidates.map(c => forwardUnified(c.input, result.package.tensors).score));
  assert.deepEqual(JSON.parse(fresh.stdout), scores);
  const baselinePath = process.env.CLI_LEGACY_BASELINE_PATH ?? "/Volumes/extension/code/NNAnything/training/weights/filesystem/command/fb73d4a0-cb66-4008-afa0-5569b2cdfcdc/candidate.json";
  const baseline = JSON.parse(await readFile(baselinePath, "utf8"));
  assert.equal(baseline.heads.length, 10);
  assert.equal(baseline.wires.length, 31);
  const legacyWireByHead = { pwd: "goalObserveCwd", cd: "goalSetCwd", ls: "goalListDirectory", "path.resolve": "property.path.absolute", "path.relative": "property.path.relative", "path.parts": "property.path.parent", "entry.inspect": "property.type" };
  const legacyFeaturesByGroup = Object.fromEntries(Object.keys(legacyWireByHead).map(head => [head, baseline.wires.map(wire => wire === "bias" || wire === legacyWireByHead[head] ? 1 : 0)]));
  const paired = summarizeCliPairedComparison({ groups: encoded, tensors: result.package.tensors, baseline, legacyFeaturesByGroup });
  assert.equal(paired.baselineParameterCount, 310);
  assert.equal(paired.comparableGroupCount, 7);
  assert.equal(paired.rows.find(row => row.groupRef === "pwd").baselineChoice, "pwd");
  const summary = { report: result.report, receipt: result.receipt, paired, baselinePath, scores, receipts, qualification: "Engineering TRAIN fixtures; no independent semantic evaluation or adoption." };
  await writeFile(join(output, "engineering-summary.json"), JSON.stringify(summary, null, 2));
  t.diagnostic(JSON.stringify({ initialLoss: result.report.initialLoss, finalLoss: result.report.finalLoss, paired }));
  for (const owned of sandboxes) assert.equal((await owned.cleanup()).removed, true);
  sandboxes.length = 0;
});
