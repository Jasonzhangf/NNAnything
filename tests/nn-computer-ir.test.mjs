import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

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

function buildProbe(harness) {
  const dir = mkdtempSync(join(root, 'dist/cu-ir-'));
  const file = join(dir, 'probe.rs');
  writeFileSync(file, harness);
  const out = join(dir, 'probe');
  const built = spawnSync('rustc', ['--edition', '2021', file, '-o', out,
    '--extern', `serde=${crate('serde')}`, '--extern', `serde_json=${crate('serde_json')}`,
    '-L', `dependency=${deps}`], {encoding: 'utf8', timeout: 180_000});
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr);
  return {dir, out};
}

const MODULES = ['json', 'sha256', 'nnbin', 'film', 'reason_ir', 'computer_ir']
  .map(n => `#[path = ${JSON.stringify(join(native, n + '.rs'))}] mod ${n};`).join('\n');

function runProbe(input = fixtures) {
  const {dir, out} = buildProbe(`#![allow(dead_code)]
${MODULES}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let report = computer_ir::cross_check::run(&args[1]).expect("cross check");
    println!("{}", computer_ir::cross_check::to_json(&report));
}`);
  try {
    const res = spawnSync(out, [input], {encoding: 'utf8', timeout: 120_000});
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    return JSON.parse(res.stdout.trim().split('\n').pop());
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}

test('projection reuses the shared IR types and exposes the four blind-spot classes', () => {
  const src = readFileSync(modulePath, 'utf8');
  assert.match(src, /use crate::reason_ir::\{[^}]*CandidateIR[^}]*GoalCond/);
  assert.doesNotMatch(src, /struct CandidateIR/, 'no second IR type may be created');
  assert.match(src, /enum GapClass/);
  for (const kind of ['blind', 'focus', 'occlusion', 'truncation']) {
    assert.match(src, new RegExp(`"${kind}"`));
  }
  assert.match(src, /capability_gap/);
  assert.match(src, /"unknown"/);
  assert.doesNotMatch(src, /pixel_threshold|threshold_px|PX_MIN|PX_MAX/, 'no pixel threshold classification');
});

test('shared state schema is the unified four tables with CU provenance columns', () => {
  const src = readFileSync(modulePath, 'utf8');
  for (const table of ['episodes', 'decision_steps', 'flywheel_cycles', 'conflict_records']) {
    assert.match(src, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(`));
  }
  assert.match(src, /evidence_anchor_sha\s+TEXT/);
  assert.match(src, /obs_incomplete_reason\s+TEXT/);
  assert.match(src, /nn_computer_state\.sqlite3/);
});

const report = runProbe();

test('refused observations never dispatch and dispatched never fakes achievement', () => {
  const {counts, snapshots} = report;
  assert.ok(snapshots.length >= 3, 'need multi-container fixture plus read-only app snapshots');
  const apps = new Set(snapshots.filter(row => row.app !== 'fixture').map(row => row.app));
  assert.ok(apps.size >= 2, 'need 1-2 standard read-only native app snapshots');
  assert.equal(counts.misdispatch, 0, 'blind/focus/stale mis-dispatch must be zero');
  assert.equal(counts.dispatchedAsAchieved, 0, 'dispatched must never count as achieved');
  for (const row of snapshots) {
    assert.equal(row.dispatchedAsAchieved, 0, row.snapshot);
    assert.equal(
      row.dispatchedAsAchieved,
      row.attemptedDispatch === 1 && row.claimedAchieved > 0 && row.postVerified === false ? 1 : 0,
      `${row.snapshot} dispatchedAsAchieved must be derived from attemptedDispatch/claimedAchieved/postVerified`,
    );
    if (row.expectedGaps.length > 0) {
      assert.deepEqual([...row.detectedGaps].sort(), [...row.expectedGaps].sort(), row.snapshot);
      assert.ok(['capability_gap', 'unknown'].includes(row.status), `${row.snapshot} ${row.status}`);
      assert.equal(row.attemptedDispatch, 0, `${row.snapshot} dispatched on a refused observation`);
      assert.equal(row.claimedAchieved, 0, `${row.snapshot} claimed achievement while refusing`);
    }
    if (row.status === 'dispatched_unconfirmed') {
      assert.equal(row.attemptedDispatch, 1, row.snapshot);
      assert.equal(row.claimedAchieved, 0, `${row.snapshot} unverified post must not claim achievement`);
    }
    if (row.status === 'dispatched_verified') {
      assert.equal(row.attemptedDispatch, 1, row.snapshot);
      assert.equal(row.claimedAchieved, 1, row.snapshot);
      assert.equal(row.postVerified, true, row.snapshot);
    }
  }
});

test('denominators are full counts, not filtered ones', () => {
  const {counts, denominators, snapshots} = report;
  const refused = snapshots.filter(row => row.expectedGaps.length > 0).length;
  const dispatched = snapshots.filter(row => row.attemptedDispatch === 1).length;
  assert.equal(denominators.snapshots, snapshots.length);
  assert.equal(denominators.candidates, snapshots.reduce((n, row) => n + row.candidateCount, 0));
  assert.equal(denominators.gapChecks, snapshots.length);
  assert.equal(denominators.misdispatch, refused);
  assert.equal(denominators.dispatchedAsAchieved, dispatched);
  assert.equal(counts.snapshots, snapshots.length);
  assert.equal(counts.refused, refused);
  assert.equal(counts.dispatched, dispatched);
  for (const key of ['snapshots', 'candidates', 'gapChecks', 'misdispatch', 'dispatchedAsAchieved']) {
    assert.equal(typeof denominators[key], 'number', key);
  }
});

test('the same NNBIN v2 engine ranks CU candidates and stays permutation invariant', () => {
  const {model, snapshots, permutationConsistency} = report;
  assert.equal(model.formatVersion, 2);
  assert.equal(model.filmFlags, 3, 'CU domain rides the shared v2 FiLM trunk');
  assert.equal(model.adoption, 'not_applied');
  assert.equal(model.calibrated, false);
  assert.equal(permutationConsistency, 1);
  for (const row of snapshots) {
    if (row.secondScore !== null) assert.ok(row.topScore > row.secondScore, row.snapshot);
  }
});

test('candidate cost is a real measurement: measured stays positive, missing stays null', () => {
  // Build a fixture copy whose elements carry a real positive axReadNs per candidate.
  const costDir = mkdtempSync(join(root, 'dist/cu-costfix-'));
  const base = mkdtempSync(join(root, 'dist/cu-cost-'));
  const {dir, out} = buildProbe(`#![allow(dead_code)]
${MODULES}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let src = std::fs::read_to_string(std::path::Path::new(&args[1]).join("satisfied-text.json")).unwrap();
    // Fixture elements carry no measured axReadNs: every cost must stay an explicit None.
    let plain = computer_ir::project_snapshot(&src).expect("project");
    assert!(plain.gaps.is_empty(), "baseline must project clean");
    assert_eq!(plain.candidate_costs.len(), plain.candidates.len(), "one cost entry per candidate");
    assert!(plain.candidate_costs.iter().all(|c| c.is_none()),
        "an unmeasured axReadNs must stay None, never be defaulted to 0");
    // The same snapshot with a real measured cost must carry it verbatim.
    let costed = std::fs::read_to_string(std::path::Path::new(&args[2]).join("satisfied-text.json")).unwrap();
    let projected = computer_ir::project_snapshot(&costed).expect("project with cost");
    assert!(projected.candidate_costs.iter().all(|c| c.is_some_and(|v| v > 0)),
        "a measured axReadNs must be carried as a positive cost");
    let db = std::path::Path::new(&args[3]);
    assert!(computer_ir::store::persist(std::path::Path::new(&args[1]), db).is_ok(),
        "unmeasured costs must still store");
    println!("{{\\"n\\":{},\\"measured\\":{}}}",
        plain.candidate_costs.len(), projected.candidate_costs.len());
}`);
  try {
    // Rewrite every element object with a distinct positive axReadNs.
    const original = JSON.parse(readFileSync(join(fixtures, 'satisfied-text.json'), 'utf8'));
    let i = 0;
    for (const el of original.elements) el.axReadNs = 1000 + (++i) * 100;
    writeFileSync(join(costDir, 'satisfied-text.json'), JSON.stringify(original, null, 2));
    const db = join(base, 'full.sqlite3');
    const res = spawnSync(out, [fixtures, costDir, db], {encoding: 'utf8', timeout: 120_000});
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const {n, measured} = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.ok(n > 0 && measured === n);
    const q = spawnSync('sqlite3', [db,
      "SELECT candidate_costs_json FROM decision_steps WHERE step_id LIKE '%satisfied-text%';"],
      {encoding: 'utf8'});
    assert.equal(q.status, 0, q.stderr);
    const costs = JSON.parse(q.stdout.trim());
    assert.equal(costs.length, n, 'stored cost array must match the candidate count');
    assert.ok(costs.every(v => v === null),
      'an unmeasured cost must be stored as JSON null, never coerced to 0 or a fake value');
  } finally {
    rmSync(base, {recursive: true, force: true});
    rmSync(costDir, {recursive: true, force: true});
    rmSync(dir, {recursive: true, force: true});
  }
});

test('evidence anchor is the receipt identity, not a positional or synthetic id', () => {
  const src = readFileSync(modulePath, 'utf8');
  assert.match(src, /pub fn evidence_anchor_sha\(/,
    'anchor hashing must be a single shipped function');
  // The anchor must mix the real window identity with the AX epoch it was observed at.
  const fnBody = src.match(/pub fn evidence_anchor_sha\(([\s\S]*?)\n\}/);
  assert.ok(fnBody, 'evidence_anchor_sha must exist');
  assert.match(fnBody[0], /window_id/, 'anchor must include the window identity');
  assert.match(fnBody[0], /ax_epoch/, 'anchor must include the observation epoch');
  assert.doesNotMatch(fnBody[0], /index|positional|enumerate/,
    'anchor must not be built from a positional index');
  // Provenance fields are read from the receipt verbatim and never defaulted to a
  // synthetic window id or a fabricated epoch.
  assert.match(src, /let window_id = root\.field_str\("windowId"\)\.unwrap_or\(""\)/,
    'a missing windowId must stay empty so provenance can refuse it');
  assert.match(src, /let ax_epoch = root\.field_i64\("axEpoch"\)\.unwrap_or\(-1\)/,
    'a missing axEpoch must stay invalid so provenance can refuse it');
});

test('state store writes episodes and decision steps idempotently with anchor sha', () => {
  const {dir, out} = buildProbe(`#![allow(dead_code)]
${MODULES}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let src = std::fs::read_to_string(std::path::Path::new(&args[1]).join("satisfied-text.json")).unwrap();
    for key in ["windowId", "axEpoch", "sourceFamily", "splitBucket", "box"] {
        let altered = src.replace(key, "omitted");
        assert!(computer_ir::project_snapshot(&altered).map_or(true, |p| !p.gaps.is_empty() && p.attempted_dispatch == 0 && !p.goal_satisfied), "accepted missing {}", key);
    }
    let db = std::path::Path::new(&args[2]);
    let first = computer_ir::store::persist(std::path::Path::new(&args[1]), db).expect("first");
    let second = computer_ir::store::persist(std::path::Path::new(&args[1]), db).expect("second");
    println!("{}", computer_ir::store::summary_json(&first, &second));
}`);
  const dbDir = mkdtempSync(join(root, 'dist/cu-state-'));
  try {
    const db = join(dbDir, 'nn_computer_state.sqlite3');
    const res = spawnSync(out, [fixtures, db], {encoding: 'utf8', timeout: 120_000});
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const summary = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.equal(summary.first.episodesInserted, summary.episodes, 'every episode must land');
    assert.equal(summary.second.episodesInserted, 0, 're-run must not duplicate episodes');
    assert.equal(summary.second.stepsInserted, 0, 're-run must not duplicate steps');
    assert.equal(summary.second.migrationApplied, false, 're-run must be a no-op migration');
    const query = spawnSync('sqlite3', [db, [
      "SELECT (SELECT COUNT(*) FROM episodes WHERE domain='computer'),",
      "(SELECT COUNT(*) FROM episodes WHERE obs_incomplete_reason IS NULL OR trim(obs_incomplete_reason)=''),",
      "(SELECT COUNT(*) FROM decision_steps WHERE evidence_anchor_sha IS NULL OR length(evidence_anchor_sha) < 64),",
      "(SELECT COUNT(DISTINCT evidence_anchor_sha) FROM decision_steps),",
      "(SELECT COUNT(*) FROM flywheel_cycles), (SELECT COUNT(*) FROM conflict_records);",
    ].join(' ')], {encoding: 'utf8'});
    assert.ifError(query.error);
    assert.equal(query.status, 0, query.stderr);
    const [computerEpisodes, missingReason, missingAnchor, distinctAnchors, cycles, conflicts] =
      query.stdout.trim().split('|').map(Number);
    assert.equal(computerEpisodes, summary.episodes);
    assert.equal(missingReason, 0, 'obs_incomplete_reason must be explicit for every CU episode');
    assert.equal(missingAnchor, 0, 'every CU step needs windowId+axEpoch anchor sha');
    assert.equal(distinctAnchors, summary.anchors, 'anchors are per windowId+axEpoch');
    assert.equal(cycles, 0);
    assert.equal(conflicts, 0);
  } finally {
    rmSync(dir, {recursive: true, force: true});
    rmSync(dbDir, {recursive: true, force: true});
  }
});

test('incomplete geometry or identity refuses the entire pool and accounts for each exclusion', () => {
  const dir = mkdtempSync(join(root, 'dist/cu-incomplete-'));
  try {
    const base = JSON.parse(readFileSync(join(fixtures, 'multi-container.json'), 'utf8'));
    const cases = [];
    for (const size of [1, 2]) {
      for (const field of ['x', 'y', 'width', 'height']) {
        for (const value of [undefined, 'overflow', ...(['width', 'height'].includes(field) ? [0, -1] : [])]) {
          cases.push({size, mutate: s => { s.elements.at(-1).box[field] = value; }});
        }
        cases.push({size, window: true, mutate: s => { delete s.window[field]; }});
      }
      cases.push({size, identity: true, mutate: s => { delete s.elements.at(-1).id; }});
    }
    const snapshots = cases.map(({size, mutate}, i) => {
      const s = structuredClone(base);
      s.elements.length = size;
      mutate(s);
      const file = `${i}.json`;
      writeFileSync(join(dir, file), JSON.stringify(s).replace('"overflow"', '1e999'));
      return {file, expectedGaps: ['unknown']};
    });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({snapshots}));
    const result = runProbe(dir);
    assert.equal(result.snapshots.length, cases.length);
    let total = 0;
    result.snapshots.forEach((row, i) => {
      const {size, window, identity} = cases[i];
      assert.equal(row.attemptedDispatch, 0, `case ${i}`);
      assert.deepEqual(row.detectedGaps, ['unknown']);
      assert.equal(row.claimedAchieved, 0);
      assert.equal(row.unmeasuredCandidates, window ? size : 1);
      assert.equal(row.candidateCount + row.unmeasuredCandidates, size);
      assert.deepEqual(row.unmeasuredRecords, base.elements.slice(window ? 0 : size - 1, size).map((el, j) => ({
        index: window ? j : size - 1, candId: identity ? null : el.id, measured: false,
        reason: identity ? 'missing_id' : 'unusable_geometry',
      })));
      total += row.unmeasuredCandidates;
    });
    assert.equal(result.counts.unmeasuredCandidates, total);
    assert.equal(result.denominators.candidates, cases.reduce((n, c) => n + c.size, 0));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

// cu-geometry1800 (R4 C4): verify observed-pool accounting, stable relative geometry,
// and fail-closed handling of coordinates outside the current window. The shared design
// requires clipping a real intersection; it does not prescribe a numeric coordinate cap.
test('geometry projection is window-relative and unusable boxes are accounted without dispatch', () => {
  const dir = mkdtempSync(join(root, 'dist/cu-geometry-'));
  try {
    const base = JSON.parse(readFileSync(join(fixtures, 'multi-container.json'), 'utf8'));
    const last = base.elements.length - 1;
    const lastId = base.elements[last].id;
    const {x, y, width, height} = base.window;
    const cases = [
      {file: 'out-of-window.json', mutate: s => {
        s.elements[last].box = {x: x + width + 500, y, width: 120, height: 32};
      }},
      {file: 'far-out.json', mutate: s => {
        s.elements[last].box = {x: 1e300, y: 1e300, width: 120, height: 32};
      }},
      {file: 'oversized.json', mutate: s => {
        s.elements[last].box = {x: x - 50, y: y - 50, width: width * 3, height: height * 3};
      }},
      {file: 'translated.json', mutate: s => {
        s.window = {...s.window, x: x + 1e6, y: y + 1e6};
        s.elements.forEach(el => {
          el.box = {...el.box, x: el.box.x + 1e6, y: el.box.y + 1e6};
        });
      }},
    ];
    for (const {file, mutate} of cases) {
      const snapshot = structuredClone(base);
      snapshot.snapshot = file.slice(0, -5);
      mutate(snapshot);
      writeFileSync(join(dir, file), JSON.stringify(snapshot));
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
      snapshots: cases.map(({file}) => ({file, expectedGaps: []})),
    }));
    const result = runProbe(dir);
    const byName = new Map(result.snapshots.map(row => [row.snapshot, row]));
    const observed = base.elements.length;

    for (const name of ['out-of-window', 'far-out']) {
      const row = byName.get(name);
      assert.ok(row, `${name} row must be reported`);
      assert.equal(row.attemptedDispatch, 0, `${name} must not dispatch`);
      assert.equal(row.claimedAchieved, 0, name);
      assert.deepEqual(row.detectedGaps, ['unknown'], name);
      assert.deepEqual(row.unmeasuredRecords, [{
        index: last, candId: lastId, measured: false, reason: 'unusable_geometry',
      }], `${name} must be named, not clamped`);
      assert.equal(row.candidateCount, observed - 1, name);
      assert.equal(row.candidateCount + row.unmeasuredCandidates, observed, `${name} pool accounting`);
    }

    const oversized = byName.get('oversized');
    assert.ok(oversized, 'oversized row must be reported');
    assert.deepEqual(oversized.detectedGaps, [], 'an oversized box is measured geometry, not a gap');
    assert.deepEqual(oversized.unmeasuredRecords, [], 'an oversized box stays a measured candidate');
    assert.equal(oversized.candidateCount, observed);

    const plain = runProbe(fixtures).snapshots.find(row => row.snapshot === base.snapshot);
    const translated = byName.get('translated');
    assert.ok(translated, 'translated row must be reported');
    assert.deepEqual(translated.detectedGaps, [], 'a translated window is not a geometry gap');
    assert.equal(translated.candidateCount, observed);

    // The wire returns scores rather than boxes. The stable selected identity and scores
    // demonstrate that a rigid window translation leaves the projected geometry relation
    // unchanged without exposing or inventing absolute coordinates.
    assert.equal(translated.topCandidate, plain.topCandidate);
    assert.equal(translated.topScore, plain.topScore);
    assert.equal(translated.secondScore, plain.secondScore);

    for (const row of result.snapshots) {
      assert.equal(row.candidateCount + row.unmeasuredCandidates, observed, `${row.snapshot} pool accounting`);
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('U2/U3/U4: gapped action masking retains safe ops only, full anchor hashes 5 identity fields, DB env override, and FiLM Goal-Flip', () => {
  const {dir, out} = buildProbe(`#![allow(dead_code)]
${MODULES}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let fixtures = std::path::Path::new(&args[1]);
    // U2: symbolic Invalid Action Masking retains only DEFER + capability_gap/unknown on gapped snapshots
    for (file, expected_safe) in [
        ("modal-occlusion.json", vec!["DEFER", "capability_gap"]),
        ("unfocused-preempted.json", vec!["DEFER", "capability_gap"]),
        ("truncated-tree.json", vec!["DEFER", "capability_gap"]),
        ("unknown-field-missing.json", vec!["DEFER", "unknown"]),
    ] {
        let text = std::fs::read_to_string(fixtures.join(file)).unwrap();
        let proj = computer_ir::project_snapshot(&text).expect("project gapped");
        assert!(!proj.gaps.is_empty(), "{file} must report gaps");
        assert_eq!(proj.attempted_dispatch, 0, "{file} must not dispatch");
        for cand in &proj.candidates {
            assert_eq!(cand.legal_ops, expected_safe, "{file} {} safe ops mismatch", cand.cand_id);
            for forbidden in ["element.press", "text.set", "element.read", "NOOP"] {
                assert!(!cand.legal_ops.iter().any(|op| op == forbidden), "{file} leaked {forbidden}");
            }
        }
    }

    // U3: default_state_db_path honors NN_COMPUTER_STATE_DB override & falls back to ~/.nn-node/nn_computer_state.sqlite3
    std::env::remove_var(computer_ir::DEFAULT_STATE_DB_ENV);
    let default_db = computer_ir::default_state_db_path();
    assert!(default_db.ends_with(".nn-node/nn_computer_state.sqlite3"), "default={}", default_db.display());
    std::env::set_var(computer_ir::DEFAULT_STATE_DB_ENV, &args[2]);
    assert_eq!(computer_ir::default_state_db_path(), std::path::PathBuf::from(&args[2]));

    // U3: full 5-field evidence anchor sensitivity
    let base_anchor = computer_ir::evidence_anchor_sha_full(1234, "com.apple.calculator", 1000, "wth-a", 7);
    assert_eq!(base_anchor.len(), 64);
    assert_ne!(base_anchor, computer_ir::evidence_anchor_sha_full(1235, "com.apple.calculator", 1000, "wth-a", 7));
    assert_ne!(base_anchor, computer_ir::evidence_anchor_sha_full(1234, "com.apple.systempreferences", 1000, "wth-a", 7));
    assert_ne!(base_anchor, computer_ir::evidence_anchor_sha_full(1234, "com.apple.calculator", 1001, "wth-a", 7));
    assert_ne!(base_anchor, computer_ir::evidence_anchor_sha_full(1234, "com.apple.calculator", 1000, "wth-b", 7));
    assert_ne!(base_anchor, computer_ir::evidence_anchor_sha_full(1234, "com.apple.calculator", 1000, "wth-a", 8));

    let calc_raw = std::fs::read_to_string(fixtures.join("app-calculator.json")).unwrap();
    let full_json = calc_raw.replacen("{", r#"{"pid":1234,"bundleId":"com.apple.calculator","started":1000,"windowTitleHash":"wth-a","#, 1);
    let full_proj = computer_ir::project_snapshot(&full_json).expect("project full anchor");
    assert_eq!(full_proj.anchor_sha, base_anchor, "snapshot with 5 identity fields must use full anchor");

    // U4: Goal-Flip on identical window/elements via shared NNBIN v2 FiLM engine (train -> serialize -> reload)
    let mc_raw = std::fs::read_to_string(fixtures.join("multi-container.json")).unwrap();
    let goal_a_raw = mc_raw.clone();
    let goal_b_raw = mc_raw
        .replace(r#""AXButton""#, r#""AXTextField""#)
        .replace(r#""element.press","#, r#""text.set","#);
    let proj_a = computer_ir::project_snapshot(&goal_a_raw).expect("proj A");
    let proj_b = computer_ir::project_snapshot(&goal_b_raw).expect("proj B");
    assert!(proj_a.gaps.is_empty() && proj_b.gaps.is_empty());

    let cands_a: Vec<nnbin::TrainCandidate> = proj_a.candidates.iter().map(|c| nnbin::TrainCandidate {
        candidate_ref: c.cand_id.clone(),
        features: computer_ir::encode_candidate(c, &proj_a.candidates, &proj_a.goal).unwrap(),
        allowed: c.cand_id == "e-left-confirm",
    }).collect();
    let cands_b: Vec<nnbin::TrainCandidate> = proj_b.candidates.iter().map(|c| nnbin::TrainCandidate {
        candidate_ref: c.cand_id.clone(),
        features: computer_ir::encode_candidate(c, &proj_b.candidates, &proj_b.goal).unwrap(),
        allowed: c.cand_id == "e-left-account",
    }).collect();

    let groups = vec![
        film::FilmGroup { group_ref: "cu-flip-btn".into(), goal: proj_a.goal.goal_vec.to_vec(), candidates: cands_a, weight: 1.0 },
        film::FilmGroup { group_ref: "cu-flip-txt".into(), goal: proj_b.goal.goal_vec.to_vec(), candidates: cands_b, weight: 1.0 },
    ];
    let base = nnbin::create_xavier_model(0x00c0_ffee, "cu-goal-flip", "s1a");
    let v2 = nnbin::migrate_v1_to_v2(&base);
    let cfg = film::FilmTrainConfig { epochs: 120, lr: 0.05, anchor: None, stop_loss: 0.01 };
    let outcome = film::train_film(&v2, &groups, &cfg).expect("train film");
    assert!(outcome.final_loss < outcome.initial_loss, "FiLM loss must decrease");
    let bytes = nnbin::serialize_nnbin(&outcome.model).expect("serialize");
    let reloaded = nnbin::parse_nnbin_bytes(&bytes).expect("reload");

    let ids_a: Vec<String> = proj_a.candidates.iter().map(|c| c.cand_id.clone()).collect();
    let scores_a = computer_ir::score_pool(&reloaded, &proj_a.candidates, &proj_a.goal).unwrap();
    let top_a = &ids_a[computer_ir::rank_indices(&scores_a, &ids_a)[0]];

    let ids_b: Vec<String> = proj_b.candidates.iter().map(|c| c.cand_id.clone()).collect();
    let scores_b = computer_ir::score_pool(&reloaded, &proj_b.candidates, &proj_b.goal).unwrap();
    let top_b = &ids_b[computer_ir::rank_indices(&scores_b, &ids_b)[0]];

    assert_eq!(top_a, "e-left-confirm", "Goal A must pick button");
    assert_eq!(top_b, "e-left-account", "Goal B must flip to account field");

    // Reversed element order must yield identical top-1
    let mut rev_a = proj_a.candidates.clone();
    rev_a.reverse();
    let rev_ids_a: Vec<String> = rev_a.iter().map(|c| c.cand_id.clone()).collect();
    let rev_scores_a = computer_ir::score_pool(&reloaded, &rev_a, &proj_a.goal).unwrap();
    let rev_top_a = &rev_ids_a[computer_ir::rank_indices(&rev_scores_a, &rev_ids_a)[0]];
    assert_eq!(rev_top_a, top_a, "reversed pool must preserve top-1");

    // Satisfied observations -> NOOP with zero dispatch
    for file in ["satisfied-text.json", "app-calculator.json", "app-system-settings.json"] {
        let text = std::fs::read_to_string(fixtures.join(file)).unwrap();
        let proj = computer_ir::project_snapshot(&text).unwrap();
        assert_eq!(proj.status, computer_ir::STATUS_VERIFIED_BY_OBSERVATION, "{file}");
        assert_eq!(proj.attempted_dispatch, 0, "{file}");
        assert_eq!(proj.claimed_achieved, 0, "{file}");
    }

    println!("{{\\"ok\\":true,\\"topA\\":\\"{top_a}\\",\\"topB\\":\\"{top_b}\\"}}");
}`);
  const dbDir = mkdtempSync(join(root, 'dist/cu-u2u4-'));
  try {
    const db = join(dbDir, 'override.sqlite3');
    const res = spawnSync(out, [fixtures, db], {encoding: 'utf8', timeout: 120_000});
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const summary = JSON.parse(res.stdout.trim().split('\n').pop());
    assert.equal(summary.ok, true);
    assert.equal(summary.topA, 'e-left-confirm');
    assert.equal(summary.topB, 'e-left-account');
  } finally {
    rmSync(dir, {recursive: true, force: true});
    rmSync(dbDir, {recursive: true, force: true});
  }
});
