import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

// R4 missing-geometry contract:
// - `MissingGeometryRecord { cand_id, role_bits, missing_mask_reason }`
// - an element with identity resolves to `ProjectionOutcome::Numeric(CandidateIR)` or
//   `ProjectionOutcome::MissingGeometry(MissingGeometryRecord)`; there is no `Ok(None)`
// - no identity (including identity+geometry both missing) blocks as `missing_id` first
//   and is accounted separately; no synthetic id is ever produced
// - identity present + geometry missing is `unusable_geometry`
// - per case: the two identity-present pools are mutually exclusive and their union is
//   the identity-present pool; adding the identity-missing count restores the observed total
// - the legacy four-key `unmeasuredRecords` projection keeps its shape; `validate_box` and
//   `CandidateIR` are untouched, and no GUI pixel value enters classification.

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const native = join(root, 'scripts/native');
const deps = join(native, 'target/debug/deps');
const modulePath = join(native, 'computer_ir.rs');
const fixtures = join(root, 'tests/fixtures/s1-computer');

function crate(name) {
  const hit = readdirSync(deps).find(f => f.startsWith(`lib${name}-`) && f.endsWith('.rlib'));
  assert.ok(hit, `missing ${name} rlib in ${deps}; run cargo test --lib first`);
  return join(deps, hit);
}

function runProbe(input) {
  const dir = mkdtempSync(join(root, 'dist/cu-missing-geometry-'));
  const file = join(dir, 'probe.rs');
  writeFileSync(file, `#![allow(dead_code)]
#[path = ${JSON.stringify(join(native, 'json.rs'))}] mod json;
#[path = ${JSON.stringify(join(native, 'sha256.rs'))}] mod sha256;
#[path = ${JSON.stringify(join(native, 'nnbin.rs'))}] mod nnbin;
#[path = ${JSON.stringify(join(native, 'film.rs'))}] mod film;
#[path = ${JSON.stringify(join(native, 'reason_ir.rs'))}] mod reason_ir;
#[path = ${JSON.stringify(join(native, 'computer_ir.rs'))}] mod computer_ir;
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let report = computer_ir::cross_check::run(&args[1]).expect("cross check");
    println!("{}", computer_ir::cross_check::to_json(&report));
}`);
  const out = join(dir, 'probe');
  const built = spawnSync('rustc', ['--edition', '2021', file, '-o', out,
    '--extern', `serde=${crate('serde')}`, '--extern', `serde_json=${crate('serde_json')}`,
    '-L', `dependency=${deps}`], {encoding: 'utf8', timeout: 180_000});
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);
  try {
    const res = spawnSync(out, [input], {encoding: 'utf8', timeout: 120_000});
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    return JSON.parse(res.stdout.trim().split('\n').pop());
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

function runStore(input, db) {
  const dir = mkdtempSync(join(root, 'dist/cu-missing-geometry-store-'));
  const file = join(dir, 'probe.rs');
  writeFileSync(file, `#![allow(dead_code)]
#[path = ${JSON.stringify(join(native, 'json.rs'))}] mod json;
#[path = ${JSON.stringify(join(native, 'sha256.rs'))}] mod sha256;
#[path = ${JSON.stringify(join(native, 'nnbin.rs'))}] mod nnbin;
#[path = ${JSON.stringify(join(native, 'film.rs'))}] mod film;
#[path = ${JSON.stringify(join(native, 'reason_ir.rs'))}] mod reason_ir;
#[path = ${JSON.stringify(join(native, 'computer_ir.rs'))}] mod computer_ir;
fn main() {
    let args: Vec<String> = std::env::args().collect();
    match computer_ir::store::persist(std::path::Path::new(&args[1]), std::path::Path::new(&args[2])) {
        Ok(run) => println!("{}", computer_ir::store::summary_json(&run, &run)),
        Err(err) => { eprintln!("PERSIST_ERR {err}"); std::process::exit(2); }
    }
}`);
  const out = join(dir, 'probe');
  const built = spawnSync('rustc', ['--edition', '2021', file, '-o', out,
    '--extern', `serde=${crate('serde')}`, '--extern', `serde_json=${crate('serde_json')}`,
    '-L', `dependency=${deps}`], {encoding: 'utf8', timeout: 180_000});
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);
  try {
    const res = spawnSync(out, [input, db], {encoding: 'utf8', timeout: 120_000});
    return {status: res.status, stdout: res.stdout, stderr: res.stderr};
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

function sqlite(sql, db) {
  const res = spawnSync('sqlite3', [db, sql], {encoding: 'utf8'});
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim();
}

const base = JSON.parse(readFileSync(join(fixtures, 'multi-container.json'), 'utf8'));
const last = base.elements.length - 1;
const lastId = base.elements[last].id;

const cases = [
  {file: 'identity-missing.json', mutate: s => { delete s.elements[last].id; }},
  {file: 'geometry-missing.json', mutate: s => { delete s.elements[last].box.width; }},
  {file: 'geometry-degenerate.json', mutate: s => { s.elements[last].box.height = 0; }},
  {file: 'both-missing.json', mutate: s => { delete s.elements[last].id; delete s.elements[last].box.width; }},
  {file: 'numeric-baseline.json', mutate: () => {}},
];

function build(dir) {
  for (const {file, mutate} of cases) {
    const snapshot = structuredClone(base);
    snapshot.snapshot = file.slice(0, -5);
    mutate(snapshot);
    writeFileSync(join(dir, file), JSON.stringify(snapshot));
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    snapshots: cases.map(({file}) => ({file, expectedGaps: []})),
  }));
}

const dir = mkdtempSync(join(root, 'dist/cu-missing-geometry-fixtures-'));
build(dir);
const report = runProbe(dir);
const rows = new Map(report.snapshots.map(row => [row.snapshot, row]));
const observed = base.elements.length;

test.after(() => rmSync(dir, {recursive: true, force: true}));

test('identity present with usable geometry stays a numeric candidate', () => {
  const row = rows.get('numeric-baseline');
  assert.ok(row, 'numeric baseline row must be reported');
  assert.equal(row.candidateCount, observed);
  assert.equal(row.geometryMissingCandidates, 0);
  assert.equal(row.identityMissingCandidates, 0);
  assert.deepEqual(row.geometryMissingRecords, []);
  assert.deepEqual(row.detectedGaps, []);
  assert.ok(row.candidateIds.includes(lastId));
});

test('missing identity blocks as missing_id first and never invents an id', () => {
  const row = rows.get('identity-missing');
  assert.ok(row, 'identity-missing row must be reported');
  assert.equal(row.attemptedDispatch, 0, 'a missing identity must not dispatch');
  assert.equal(row.claimedAchieved, 0);
  assert.deepEqual(row.detectedGaps, ['unknown']);
  assert.equal(row.identityMissingCandidates, 1);
  assert.equal(row.geometryMissingCandidates, 0, 'identity branch is taken before geometry');
  assert.deepEqual(row.geometryMissingRecords, []);
  assert.equal(row.candidateCount, observed - 1);
  assert.deepEqual(row.unmeasuredRecords, [{
    index: last, candId: null, measured: false, reason: 'missing_id',
  }], 'no synthetic id may appear in the missing-identity record');
  assert.ok(!row.candidateIds.includes(lastId), 'the unobserved element must not stay in the pool');
});

test('identity present with unusable geometry is named, not clamped', () => {
  for (const name of ['geometry-missing', 'geometry-degenerate']) {
    const row = rows.get(name);
    assert.ok(row, `${name} row must be reported`);
    assert.equal(row.attemptedDispatch, 0, `${name} must not dispatch`);
    assert.equal(row.claimedAchieved, 0, name);
    assert.deepEqual(row.detectedGaps, ['unknown'], name);
    assert.equal(row.identityMissingCandidates, 0, name);
    assert.equal(row.geometryMissingCandidates, 1, name);
    assert.equal(row.candidateCount, observed - 1, name);
    const [record] = row.geometryMissingRecords;
    assert.deepEqual(Object.keys(record).sort(), ['candId', 'missingMaskReason', 'roleBits'],
      'MissingGeometryRecord is exactly three fields');
    assert.equal(record.candId, lastId, 'the record carries the observed identity verbatim');
    assert.equal(record.missingMaskReason, 'unusable_geometry', name);
    assert.deepEqual(row.unmeasuredRecords, [{
      index: last, candId: lastId, measured: false, reason: 'unusable_geometry',
    }], name);
    assert.ok(!row.candidateIds.includes(lastId), `${name} pool must exclude the unmeasured element`);
  }
  const missing = rows.get('geometry-missing').geometryMissingRecords[0];
  const degenerate = rows.get('geometry-degenerate').geometryMissingRecords[0];
  assert.equal(missing.roleBits, degenerate.roleBits,
    'role bits come from identity, role, container and facts, never from the box');
});

test('both missing stays an identity block, not a geometry record', () => {
  const row = rows.get('both-missing');
  assert.ok(row, 'both-missing row must be reported');
  assert.equal(row.attemptedDispatch, 0);
  assert.equal(row.identityMissingCandidates, 1);
  assert.equal(row.geometryMissingCandidates, 0);
  assert.deepEqual(row.geometryMissingRecords, []);
  assert.deepEqual(row.unmeasuredRecords, [{
    index: last, candId: null, measured: false, reason: 'missing_id',
  }]);
});

test('identity-present pools are exclusive and their union restores the observed pool', () => {
  for (const [name, row] of rows) {
    const geometryIds = row.geometryMissingRecords.map(r => r.candId);
    assert.deepEqual(geometryIds.filter(id => row.candidateIds.includes(id)), [],
      `${name}: a candidate cannot also be missing geometry`);
    assert.equal(new Set(row.candidateIds).size, row.candidateIds.length, `${name}: candidate ids are unique`);
    assert.equal(row.candidateCount, row.candidateIds.length, name);
    assert.equal(row.candidateCount + row.geometryMissingCandidates, observed - row.identityMissingCandidates,
      `${name}: identity-present pools are the identity-present count`);
    assert.equal(row.candidateCount + row.geometryMissingCandidates + row.identityMissingCandidates, observed,
      `${name}: original pool total stays counted`);
    assert.equal(row.unmeasuredCandidates, row.geometryMissingCandidates + row.identityMissingCandidates,
      `${name}: legacy unmeasured count is the sum of both named branches`);
    assert.equal(row.unmeasuredRecords.length, row.unmeasuredCandidates, name);
  }
});

test('counts and denominators stay full and split by branch', () => {
  const identity = [...rows.values()].reduce((n, r) => n + r.identityMissingCandidates, 0);
  const geometry = [...rows.values()].reduce((n, r) => n + r.geometryMissingCandidates, 0);
  assert.equal(identity, 2, 'identity-missing plus both-missing');
  assert.equal(geometry, 2, 'geometry-missing plus geometry-degenerate');
  assert.equal(report.counts.geometryMissingCandidates, geometry);
  assert.equal(report.counts.identityMissingCandidates, identity);
  assert.equal(report.counts.unmeasuredCandidates, geometry + identity);
  assert.equal(report.denominators.candidates, rows.size * observed);
  assert.equal(report.denominators.geometryMissingCandidates, geometry);
  assert.equal(report.denominators.identityMissingCandidates, identity);
  assert.equal(report.counts.misdispatch, 0);
  assert.equal(report.counts.dispatchedAsAchieved, 0);
});

test('geometry-missing fixtures persist a reconciled pool with named missing geometry rows', () => {
  const dbDir = mkdtempSync(join(root, 'dist/cu-missing-geometry-db-'));
  const db = join(dbDir, 'nn_computer_state.sqlite3');
  try {
    const res = runStore(dir, db);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const summary = JSON.parse(res.stdout.trim().split('\n').pop());
    const expectedMissing = [...rows.values()].reduce((n, r) => n + r.geometryMissingCandidates, 0);
    const expectedNumeric = [...rows.values()].reduce((n, r) => n + r.candidateCount, 0);
    const expectedIdentity = [...rows.values()].reduce((n, r) => n + r.identityMissingCandidates, 0);
    const reconcile = summary.poolReconcile;
    assert.ok(reconcile, 'summary must name the pool reconciliation counts');
    assert.equal(reconcile.observedElements, rows.size * observed);
    assert.equal(reconcile.numericCandidates, expectedNumeric);
    assert.equal(reconcile.missingGeometryCandidates, expectedMissing);
    assert.equal(reconcile.identityMissingCandidates, expectedIdentity);
    assert.equal(reconcile.reconciledSteps, summary.steps, 'every decision step was reconciled');
    assert.equal(expectedNumeric + expectedMissing + expectedIdentity, rows.size * observed);
    for (const name of ['geometry-missing', 'geometry-degenerate']) {
      const raw = sqlite(`SELECT missing_geometry_json FROM decision_steps WHERE step_id LIKE '%:${name}:%';`, db);
      const stored = JSON.parse(raw);
      assert.equal(stored.length, 1, `${name}: the missing-geometry element is stored, not dropped`);
      assert.deepEqual(Object.keys(stored[0]).sort(), ['candId', 'missingMaskReason', 'roleBits'], name);
      assert.equal(stored[0].candId, lastId, name);
      assert.equal(stored[0].missingMaskReason, 'unusable_geometry', name);
      const candidates = JSON.parse(sqlite(`SELECT candidates_json FROM decision_steps WHERE step_id LIKE '%:${name}:%';`, db));
      const numericIds = candidates.map(c => c.candId);
      const missingIds = stored.map(r => r.candId);
      assert.deepEqual(missingIds.filter(id => numericIds.includes(id)), [], `${name}: pools are disjoint`);
      assert.equal(numericIds.length, rows.get(name).candidateCount, name);
    }
    const numericBaseline = JSON.parse(sqlite(
      "SELECT missing_geometry_json FROM decision_steps WHERE step_id LIKE '%:numeric-baseline:%';", db));
    assert.deepEqual(numericBaseline, [], 'a fully numeric snapshot stores an empty missing array');
    const identityMissing = JSON.parse(sqlite(
      "SELECT missing_geometry_json FROM decision_steps WHERE step_id LIKE '%:identity-missing:%';", db));
    assert.deepEqual(identityMissing, [], 'identity-blocked elements never appear as missing geometry');
  } finally {
    rmSync(dbDir, {recursive: true, force: true});
  }
});

test('the module keeps the two-branch outcome and leaves validate_box alone', () => {
  const src = readFileSync(modulePath, 'utf8');
  const reason = readFileSync(join(native, 'reason_ir.rs'), 'utf8');
  assert.match(src, /enum ProjectionOutcome/);
  assert.match(src, /Numeric\(CandidateIR\)/);
  assert.match(src, /MissingGeometry\(MissingGeometryRecord\)/);
  assert.doesNotMatch(src, /return Ok\(None\)/);
  assert.match(reason, /fn validate_box\(norm_box: &\[f64; 4\]\) -> Result<\(\), IrError> \{/,
    'validate_box keeps its single definition');
  assert.equal(reason.match(/fn validate_box/g).length, 1, 'validate_box is not duplicated or widened');
  assert.match(src, /const UNSURVEYED_GEOMETRY: &str = "unusable_geometry";/);
  assert.match(src, /const UNSURVEYED_IDENTITY: &str = "missing_id";/);
  assert.doesNotMatch(src, /pixel_threshold|threshold_px|PX_MIN|PX_MAX/);
});
