import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
const base = pathToFileURL(resolve(process.env.VALUE_FLOW_TEST_DIST ?? 'dist') + '/');
const { prepareUnifiedValueFlow, runUnifiedValueFlow, VALUE_FLOW_EXPERIMENT_ID,
  VALUE_FLOW_BRANCH_ENCODER_VERSION, VALUE_FLOW_BRANCH_EXPERIMENT_ID,
  VALUE_FLOW_MIRRORED_ENCODER_VERSION, VALUE_FLOW_MIRRORED_EXPERIMENT_ID } = await import(new URL('adapters/cli/unified-value-flow.js', base));
const { encodeValueFlowRelationshipStudent, observeValueFlowSource, enumerateValueFlowCandidates, projectValueFlowRelationship } = await import(new URL('training/value-flow-relationship-adapter.js', base));
const { createUnifiedModelPackage } = await import(new URL('training/unified-model-package.js', base));
const { loadTsJsObservedCallGraphRelations, runTsJsUnifiedDecision } = await import(new URL('adapters/tsjs-unified-recursive.js', base));
const { createXavierTensors, forwardUnifiedScore } = await import(new URL('training/unified-forward.js', base));
const { defaultThresholds } = await import(new URL('training/unified-encoder.js', base));
async function fixture(t, source) {
  const root = await mkdtemp(join(tmpdir(), 'value-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'sample.ts'), source);
  return { repoRoot: root, anchorFile: 'sample.ts', anchorSymbol: 'x', scopePaths: ['sample.ts'], direction: 'origin', maxDepth: 1, resultMode: 'all', satisfactionThreshold: 100 };
}
async function model(root, seed = 42, modelId = VALUE_FLOW_EXPERIMENT_ID, encoderVersion) {
  const tensors = createXavierTensors(seed);
  const pkg = createUnifiedModelPackage({ modelId, encoderVersion, version: 'zero-optimizer-fixture', route: { domain: 'tsjs', decisionKind: 'R' }, tensors,
    resources: { thresholdsRef: 'thresholds.json', thresholdsSchema: 'nnanything.feature-thresholds.v1', missingModeTableRef: 'missing.json', missingModeSchema: 'nnanything.unified.missing-mode.v1' },
    fixedStages: [VALUE_FLOW_EXPERIMENT_ID], calibration: 'uncalibrated', adoption: 'not_applied' });
  const path = join(root, `model-${seed}.json`);
  await writeFile(path, JSON.stringify(pkg));
  await writeFile(join(root, 'thresholds.json'), JSON.stringify({ ...defaultThresholds(), route: 'tsjs/R' }));
  await writeFile(join(root, 'missing.json'), JSON.stringify({ schema: 'nnanything.unified.missing-mode.v1', entries: [] }));
  return { path, tensors };
}
test('actual typed source yields exactly three authentic 64-slot judge vectors and no supervision input', async t => {
  const req = await fixture(t, 'function f(){let x=0; x=1; x; x=2;}');
  const prepared = await prepareUnifiedValueFlow(req);
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.groups.length, 2);
  assert.equal(prepared.readReceipt.coverage, 'complete');
  for (const group of prepared.groups) {
    assert.deepEqual(group.context.candidateGroup.candidates.map(c => c.optionSemantics), ['judge=true', 'judge=false', 'judge=unknown']);
    const converted = encodeValueFlowRelationshipStudent(group.candidate, prepared.observation);
    group.encoded.forEach((encoded, i) => {
      assert.equal(encoded.vector.length, 64);
      assert.deepEqual(encoded.vector, converted.xByOption[group.context.candidateGroup.candidates[i].optionSemantics]);
      const expectedMissing = encoded.vector.flatMap((value, index) => value === -1 ? [index] : []);
      assert.deepEqual(encoded.missingMode.map(entry => entry.slotIndex).sort((a, b) => a - b), expectedMissing);
    });
  }
  await writeFile(join(req.repoRoot, 'supervision.json'), '{"fake":"changed"}');
  assert.deepEqual(await prepareUnifiedValueFlow(req), prepared);
});
test('branch sinks, parameters, ambiguous anchors, loops and parse recovery cannot close all', async t => {
  for (const [source, status, reason] of [
    ['function f(c){let x=0; if(c){x=1;x;}else{0;}}', 'rejected', 'branch_sink_out_of_slice'],
    ['function f(c){let x=0; if(c){x=1;0;}else{x;}}', 'rejected', 'branch_sink_out_of_slice'],
    ['function f(x:number){let z=x;}', 'rejected', 'parameter_origin_out_of_slice'],
    ['function f(){let x=0; x; x;}', 'rejected', 'anchor_ambiguous'],
    ['function f(){let x=0; while(1){x;}}', 'rejected', 'control_flow_out_of_slice'],
    ['function f(){let x=0; const o={ get p() { x=2; return 42; } }; return x;}', 'rejected', 'captured_write_out_of_slice'],
    ['function f(){let x=0; class C { field = (x=2) }; return x;}', 'rejected', 'control_flow_out_of_slice'],
    ['function f(){let x=0; x; if ( }', 'failed', null],
  ]) {
    const result = await prepareUnifiedValueFlow(await fixture(t, source));
    assert.equal(result.status, status, source);
    if (reason) assert.ok(result.reasons.includes(reason), JSON.stringify(result));
  }
});
test('projection itself refuses the reviewed branch collision', () => {
  const obs = observeValueFlowSource({ relPath: 'x.ts', sourceText: 'function f(c){let x=0;if(c){x=1;x;}}' });
  for (const candidate of enumerateValueFlowCandidates(obs).filter(c => c.relationKind === 'reaching_def')) {
    assert.ok(projectValueFlowRelationship(candidate, obs).admission.reasons.includes('branch_sink_out_of_slice'));
  }
});
test('both branch outcomes require a direct, unmodified input parameter', async t => {
  for (const source of [
    'function f(){let x=71; if(false){x=91;} return x;}',
    'function f(){let x=71; if(true){x=91;} return x;}',
    'function f(){const gate=false; let x=71; if(gate){x=91;} return x;}',
    'function f(gate:boolean){gate=false; let x=71; if(gate){x=91;} return x;}',
    'function f(...gate: boolean[]){let x=71; if(gate){x=91;} return x;}',
    'function f(gate: true){let x=71; if(gate){x=91;} return x;}',
    'function f(gate:boolean){function g(){let x=71; if(gate){x=91;} return x;}}',
  ]) {
    const request = await fixture(t, source);
    const { path } = await model(request.repoRoot);
    const actual = await runUnifiedValueFlow(request, path);
    assert.equal(actual.status, 'incomplete', source);
    assert.equal(actual.achieved, false, source);
    assert.equal(actual.coverage, 'partial', source);
    assert.deepEqual(actual.reasons, ['branch_condition_out_of_slice'], source);
    assert.equal(actual.readReceipt.coverage, 'complete', source);
    assert.deepEqual(actual.decisions, [], source);
  }
  const supported = await fixture(t, 'function f(renamed:boolean){let x=71; if(renamed){x=91;} return x;}');
  assert.equal((await prepareUnifiedValueFlow(supported)).status, 'prepared');
});
test('partial source and enumeration, excluded scope and symlink escape remain explicit', async t => {
  const req = await fixture(t, 'function f(){let x=0; x=1; x;}');
  assert.equal((await prepareUnifiedValueFlow({ ...req, maxSourceBytes: 2 })).status, 'incomplete');
  const limited = await prepareUnifiedValueFlow({ ...req, maxCandidates: 1 });
  assert.equal(limited.coverage, 'partial');
  assert.ok(limited.reasons.includes('candidate_truncated'));
  await writeFile(join(req.repoRoot, 'other.ts'), '');
  assert.equal((await prepareUnifiedValueFlow({ ...req, scopePaths: ['other.ts'] })).status, 'rejected');
  const outside = await fixture(t, 'let x=0;x;');
  await symlink(join(outside.repoRoot, 'sample.ts'), join(req.repoRoot, 'escape.ts'));
  assert.equal((await prepareUnifiedValueFlow({ ...req, anchorFile: 'escape.ts', scopePaths: ['.'] })).status, 'rejected');
});
test('simple if merge remains prepared and overwritten source does not revive; package scores preserve mistakes', async t => {
  const req = await fixture(t, 'function f(c){let x=0; x=1; if(c){x=2;} x;}');
  const prepared = await prepareUnifiedValueFlow(req);
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.groups.length, 3);
  let selections = new Set();
  let observedContradiction = false;
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const { path, tensors } = await model(req.repoRoot, seed);
    const result = await runUnifiedValueFlow(req, path);
    for (let i=0; i<result.decisions.length; i++) {
      const decision = result.decisions[i];
      decision.scores.forEach((s,j) => assert.equal(s.score, forwardUnifiedScore(prepared.groups[i].encoded[j].vector, tensors)));
      selections.add(decision.selected?.option);
      if (!decision.verification.accepted) {
        observedContradiction = true;
        assert.equal(result.achieved, false);
        assert.equal(result.status, 'incomplete');
      }
      if (i === 0 && decision.selected?.option === 'judge=true') assert.equal(decision.verification.accepted, false);
    }
  }
  assert.ok(selections.size > 1, 'real initialized package choice changes submitted proposal');
  assert.ok(observedContradiction);
});
test('new process reload reproduces raw scores and decisions without optimization', async t => {
  const req = await fixture(t, 'function f(){let x=0; x;}');
  const { path } = await model(req.repoRoot, 71);
  const local = await runUnifiedValueFlow(req, path);
  const moduleUrl = new URL('adapters/cli/unified-value-flow.js', base).href;
  const script = `import {runUnifiedValueFlow} from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(await runUnifiedValueFlow(${JSON.stringify(req)}, ${JSON.stringify(path)})));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), local);
  if (process.env.VALUE_FLOW_EVIDENCE_DIR) await writeFile(join(process.env.VALUE_FLOW_EVIDENCE_DIR, 'zero-optimizer-reload.json'), child.stdout);
});
test('missing, old same-route and incompatible-resource packages fail explicitly', async t => {
  const req = await fixture(t, 'let x=0;x;');
  await assert.rejects(runUnifiedValueFlow(req, join(req.repoRoot, 'missing-package.json')));
  const old = await model(req.repoRoot, 42, 'old-call-relation');
  await assert.rejects(runUnifiedValueFlow(req, old.path), /dedicated value-flow/);
  const valid = await model(req.repoRoot, 1);
  await writeFile(join(req.repoRoot, 'thresholds.json'), '{}');
  await assert.rejects(runUnifiedValueFlow(req, valid.path), /schema/);
});

test('branch package selects the versioned encoder and rejects an old identity pair', async t => {
  const req = await fixture(t, 'function f(c){let x=0; if(c){x=1;x=2;} return x;}');
  const trial = await model(req.repoRoot, 46, VALUE_FLOW_BRANCH_EXPERIMENT_ID, VALUE_FLOW_BRANCH_ENCODER_VERSION);
  const prepared = await prepareUnifiedValueFlow(req, undefined, VALUE_FLOW_BRANCH_ENCODER_VERSION);
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.encoderVersion, VALUE_FLOW_BRANCH_ENCODER_VERSION);
  const result = await runUnifiedValueFlow(req, trial.path);
  assert.equal(result.model.encoderVersion, VALUE_FLOW_BRANCH_ENCODER_VERSION);
  for (const [index, action] of result.decisions.entries()) {
    const encodings = prepared.groups[index].encoded;
    assert.deepEqual(action.scores.map(score => score.score), encodings.map(({ vector }) => forwardUnifiedScore(vector, trial.tensors)));
  }
  assert.deepEqual(prepared.groups.map(group => group.encoded[0].vector[47]), [0, 0.5, 0.5]);
  const wrong = await model(req.repoRoot, 47, VALUE_FLOW_EXPERIMENT_ID, VALUE_FLOW_BRANCH_ENCODER_VERSION);
  await assert.rejects(runUnifiedValueFlow(req, wrong.path), /dedicated value-flow/);
  const wrongReverse = await model(req.repoRoot, 48, VALUE_FLOW_BRANCH_EXPERIMENT_ID);
  await assert.rejects(runUnifiedValueFlow(req, wrongReverse.path), /dedicated value-flow/);
});

test('value-flow packages cannot score call relations on the same tsjs/R route', async t => {
  const request = await fixture(t, 'export function root(){ return 1; }');
  for (const [seed, modelId, encoder] of [
    [71, VALUE_FLOW_EXPERIMENT_ID, undefined],
    [72, VALUE_FLOW_BRANCH_EXPERIMENT_ID, VALUE_FLOW_BRANCH_ENCODER_VERSION],
    [73, VALUE_FLOW_BRANCH_EXPERIMENT_ID, undefined],
    [74, VALUE_FLOW_MIRRORED_EXPERIMENT_ID, VALUE_FLOW_MIRRORED_ENCODER_VERSION],
    [75, VALUE_FLOW_MIRRORED_EXPERIMENT_ID, undefined],
  ]) {
    const { path } = await model(request.repoRoot, seed, modelId, encoder);
    const incompatible = error => error.code === 'MODEL_INCOMPATIBLE';
    await assert.rejects(loadTsJsObservedCallGraphRelations(path), incompatible);
    await assert.rejects(runTsJsUnifiedDecision({ grantedEffects: ['read_only'], packagePath: path }), incompatible);
    const args = ['calls', '--repo', request.repoRoot, '--scope', '.', '--entry-file', 'sample.ts',
      '--entry-symbol', 'root', '--model-package', path, '--no-log', '--compact'];
    const cli = spawnSync(resolve('dist/bin/nn-code'), args, { encoding: 'utf8' });
    assert.notEqual(cli.status, 0);
    const result = JSON.parse(cli.stdout);
    assert.equal(result.reasonCode, 'MODEL_INCOMPATIBLE');
    assert.deepEqual(result.trace.selections, []);
  }
});

test('mirrored branch package scores independent source-arm bits and rejects a mismatched pair', async t => {
  const req = await fixture(t, 'function f(p:boolean){let x=0; if(p){x=1;}else{x=2;} return x;}');
  const { path, tensors } = await model(req.repoRoot, 81, VALUE_FLOW_MIRRORED_EXPERIMENT_ID, VALUE_FLOW_MIRRORED_ENCODER_VERSION);
  const prepared = await prepareUnifiedValueFlow(req, undefined, VALUE_FLOW_MIRRORED_ENCODER_VERSION);
  assert.deepEqual(prepared.groups.map(group => group.encoded[0].vector.slice(47, 49)), [[0, 0], [1, 0], [0, 1]]);
  const result = await runUnifiedValueFlow(req, path);
  assert.equal(result.model.encoderVersion, VALUE_FLOW_MIRRORED_ENCODER_VERSION);
  assert.deepEqual(result.decisions.map(item => item.scores.map(score => score.score)),
    prepared.groups.map(group => group.encoded.map(item => forwardUnifiedScore(item.vector, tensors))));
  const wrong = await model(req.repoRoot, 82, VALUE_FLOW_MIRRORED_EXPERIMENT_ID);
  await assert.rejects(runUnifiedValueFlow(req, wrong.path), /dedicated value-flow/);
});

test('local CLI uses the dedicated package and reports the same observed decisions', async t => {
  const req = await fixture(t, 'function f(){let x=0; x;}');
  const { path } = await model(req.repoRoot, 71);
  const direct = await runUnifiedValueFlow(req, path);
  const args = ['value-flow', '--repo', req.repoRoot, '--scope', 'sample.ts', '--anchor-file', 'sample.ts',
    '--anchor-symbol', 'x', '--model-package', path, '--no-log', '--compact'];
  const child = spawnSync(resolve('dist/bin/nn-code'), args, { encoding: 'utf8' });
  assert.equal(child.status, direct.achieved ? 0 : 2, child.stderr);
  const actual = JSON.parse(child.stdout);
  assert.equal(actual.model.modelId, VALUE_FLOW_EXPERIMENT_ID);
  assert.equal(actual.status, direct.status);
  assert.deepEqual(actual.trace.readReceipt, direct.readReceipt);
  assert.deepEqual(actual.trace.decisions, direct.decisions);
  const proofs = direct.decisions.filter(item => item.verification.accepted && item.selected?.option === 'judge=true');
  assert.deepEqual(actual.edges.map(edge => edge.relationRef), proofs.map(item => item.relationRef));
});
