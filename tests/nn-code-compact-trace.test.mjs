import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const bin = resolve(process.env.NN_CODE_BIN ?? 'dist/bin/nn-code');
const model = process.env.NN_CODE_MODEL ?? join(homedir(), '.nn-node/models/nn-code-policy.nnbin');
function fixture(t) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 's9 repo-')));
  t.after(() => rmSync(repo, {recursive:true, force:true}));
  writeFileSync(join(repo, 'a.ts'), 'export function alpha() {}\n' + '// alphabet\n'.repeat(8));
  const run = (rc, op, ...args) => {
    const options = op === 'trace' ? [] : ['--repo', repo, ...(args.includes('--scope') ? [] : ['--scope', 'a.ts']), '--compact'];
    const p = spawnSync(bin, [op, ...options, ...args], {encoding:'utf8', cwd: repo,
      env:{HOME:repo, PATH:process.env.PATH, NN_CODE_NO_AUTO_DAEMON:'1', NN_CODE_MODEL:model, NN_CODE_DB_PATH:join(repo,'state.sqlite3')}});
    assert.ifError(p.error);
    assert.equal(p.status, rc, p.stderr + p.stdout.slice(0,500));
    return JSON.parse(p.stdout);
  };
  run.repo = repo;
  run.sql = sql => {
    const p = spawnSync('sqlite3', [join(repo, 'state.sqlite3'), sql], {encoding:'utf8'});
    assert.equal(p.status, 0, p.stderr);
  };
  return run;
}

test('compact hit opts into trace without changing the short answer', t => {
  const run = fixture(t);
  const hit = run(0,'search','--pattern','alpha');
  assert.equal(hit.executionTrace, undefined);
  const traced = run(0,'search','--pattern','alpha','--with-trace');
  assert.deepEqual(traced.matches, hit.matches);
  assert.match(traced.executionTrace.commandLine, /rg.*alpha/);
});

for (const op of ['symbols', 'calls', 'discover-verify', 'value-flow']) {
  test(`${op} keeps the actual steps on a compact miss`, t => {
    const run = fixture(t);
    const result = run(1, op, '--symbol', 'absent', ...(op === 'value-flow' ? ['--direction','origin'] : []));
    assert.equal(result.status, 'not_found');
    assert.deepEqual(result.looseMatches, []);
    assert.ok(result.diagnosticHint);
    assert.match(result.executionTrace.commandSummary, /literal_word.*a\.ts/);
    assert.equal(result.executionTrace.steps[0].params.symbol, 'absent');
    const last = run(0, 'trace', '--last', '--compact');
    assert.equal(last.runId, result.runId);
    assert.deepEqual(last.executionTrace, result.executionTrace);
    assert.equal(last.receipts, undefined);
  });
}

test('trace --last filters by caller and canonical repository, preserves search results', t => {
  const run = fixture(t);
  const hit = run(0, 'search', '--pattern', 'alpha', '--caller', 'first', '--with-trace');
  const miss = run(1, 'search', '--pattern', 'alpha|omega', '--caller', 'second');
  assert.match(miss.diagnosticHint, /--regex/);
  assert.match(miss.executionTrace.commandSummary, /literal_substring.*a\.ts.*rgExitCode=1/);
  assert.equal(run(0, 'trace', '--last').runId, miss.runId);
  const replay = run(0, 'trace', '--last', '--repo', './.', '--caller', 'first', '--compact');
  assert.equal(replay.runId, hit.runId);
  assert.deepEqual(replay.matches, hit.matches);
  assert.deepEqual(replay.executionTrace, hit.executionTrace);
  assert.equal(replay.provenanceCommand, `nn-code trace --run-id ${hit.runId}`);
  run(4, 'trace', '--last', '--run-id', hit.runId);
});


test('incomplete and rejected responses force inline trace without opt-in', t => {
  const run = fixture(t);
  const partial = run(2, 'search', '--regex', '--pattern', 'alpha', '--max-results', '1');
  assert.equal(partial.status, 'incomplete');
  assert.ok(partial.executionTrace.commandSummary);
  const replay = run(0, 'trace', '--run-id', partial.runId, '--compact');
  assert.deepEqual(replay.executionTrace, partial.executionTrace);
  for (const args of [['--regex', '--pattern', '['], ['--pattern', 'alpha', '--full']]) {
    const rejected = run(4, 'search', ...args);
    assert.equal(rejected.status, 'rejected');
    assert.ok(rejected.executionTrace.commandSummary);
    assert.ok(Array.isArray(rejected.executionTrace.steps));
  }
});

test('loose matches are capped at five in live and replay views', t => {
  const run = fixture(t);
  for (const flags of [[], ['--with-trace']]) {
    const miss = run(1, 'symbols', '--symbol', 'alph', ...flags);
    assert.equal(miss.looseMatches.length, 5);
    assert.ok(miss.diagnosticHint);
    const replay = run(0, 'trace', '--run-id', miss.runId, '--compact');
    assert.deepEqual(replay.looseMatches, miss.looseMatches);
  }
});

test('trace latest uses start time then row order and does not record replay', t => {
  const run = fixture(t);
  const first = run(0, 'search', '--pattern', 'alpha', '--caller', 'a');
  const second = run(1, 'search', '--pattern', 'missing', '--caller', 'a');
  run.sql(`UPDATE episodes SET started_at_ms=100; UPDATE episodes SET started_at_ms=200 WHERE run_id='${first.runId}';`);
  assert.equal(run(0, 'trace', '--last').runId, first.runId);
  run.sql('UPDATE episodes SET started_at_ms=300;');
  assert.equal(run(0, 'trace', '--last', '--repo', run.repo, '--caller', 'a').runId, second.runId);
  run(0, 'trace', '--run-id', first.runId);
  assert.equal(run(0, 'trace', '--last').runId, second.runId);
  const other = run(0, 'search', '--pattern', 'alpha', '--repo', run.repo + '/..', '--scope', run.repo.split('/').at(-1) + '/a.ts', '--caller', 'a');
  assert.equal(run(0, 'trace', '--last', '--caller', 'a').runId, other.runId);
  assert.equal(run(0, 'trace', '--last', '--repo', run.repo, '--caller', 'a').runId, second.runId);
});

test('diagnosticHint covers regex metachars, symbols wildcards, and non-compact search', t => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'bug0032-')));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(join(repo, 'a.ts'), 'export function alpha() {}\n');
  const raw = (rc, ...args) => {
    const p = spawnSync(bin, [...args, '--repo', repo, '--scope', 'a.ts'], {
      encoding: 'utf8',
      cwd: repo,
      env: { HOME: repo, PATH: process.env.PATH, NN_CODE_NO_AUTO_DAEMON: '1', NN_CODE_MODEL: model, NN_CODE_DB_PATH: join(repo, 'state.sqlite3') },
    });
    assert.ifError(p.error);
    assert.equal(p.status, rc, p.stderr + p.stdout.slice(0, 500));
    return JSON.parse(p.stdout);
  };
  const def = raw(1, 'search', '--pattern', '^.+');
  assert.equal(def.status, 'not_found');
  assert.match(def.diagnosticHint ?? '', /--regex/);
  const escaped = raw(1, 'search', '--pattern', 'foo\\.bar', '--compact');
  assert.equal(escaped.status, 'not_found');
  assert.match(escaped.diagnosticHint ?? '', /--regex/);
  const wild = raw(1, 'symbols', '--symbol', '*');
  assert.equal(wild.status, 'not_found');
  assert.match(wild.diagnosticHint ?? '', /--list/);
});
