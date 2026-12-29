import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import test from 'node:test';

// Uses the built public executable. No mocked backend and no implicit build.
test('diff-impact persists JSON receipts; every child replays with its caller; corrupt history is rejected', () => {
  const binary = resolve(process.env.NN_CODE_TEST_BIN || 'scripts/native/target/release/nn-code');
  const root = mkdtempSync(join(tmpdir(), 'nn-code-impact-replay-'));
  const repo = join(root, 'repo');
  const db = join(root, 'state.db');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const run = (exe, args) => {
    const result = spawnSync(exe, args, { env, encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(result.error, undefined);
    return result;
  };
  const sql = text => {
    const result = run('sqlite3', [db, text]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const cli = args => { const result = run(binary, args); return { ...result, value: JSON.parse(result.stdout) }; };
  try {
    mkdirSync(repo);
    for (const args of [['init', '-q'], ['symbolic-ref', 'HEAD', 'refs/heads/fixture']]) {
      const result = run('git', ['-C', repo, ...args]); assert.equal(result.status, 0, result.stderr);
    }
    const file = join(repo, 'sample.ts');
    writeFileSync(file, 'export function target() { return 1; }\nexport function caller() { return target(); }\n');
    for (const args of [['add', '.'], ['commit', '-qm', 'fixture']]) {
      const result = run('git', ['-C', repo, ...args]); assert.equal(result.status, 0, result.stderr);
    }
    writeFileSync(file, 'export function target() { return 2; }\nexport function caller() { return target(); }\n');
    const result = cli(['diff-impact', '--repo', repo, '--rev', 'HEAD', '--scope', 'sample.ts', '--db-path', db, '--caller', 's7-replay-fixture']);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.value.status, 'incomplete');
    assert.equal(result.value.coverageComplete, false);
    assert.ok(result.value.gaps.includes('top_level_inventory_only_extent_to_next_declaration_macro_context_unknown'));
    const ids = [result.value.runId, ...result.value.childRunIds];
    assert.ok(ids.length >= 3);
    for (const id of ids) {
      const trace = cli(['trace', '--run-id', id, '--db-path', db]);
      assert.equal(trace.status, 0, trace.stderr);
      assert.equal(trace.value.runId, id);
      assert.equal(trace.value.telemetry.callerApp, 's7-replay-fixture');
      assert.equal(sql(`SELECT caller_app FROM episodes WHERE run_id='${id}';`), 's7-replay-fixture');
      assert.ok(Number(sql(`SELECT COUNT(*) FROM receipts WHERE run_id='${id}';`)) > 0);
    }
    assert.equal(sql('PRAGMA foreign_key_check;'), '');
    const diffId = result.value.childRunIds[0];
    assert.equal(sql(`SELECT MIN(json_valid(raw_payload)) FROM receipts WHERE run_id='${diffId}';`), '1');
    // Retain the historical failure shape: raw patch text in a JSON result column.
    sql(`UPDATE receipts SET raw_payload='diff --git a/sample.ts b/sample.ts' WHERE run_id='${diffId}';`);
    const rejected = cli(['trace', '--run-id', diffId, '--db-path', db]);
    assert.equal(rejected.status, 4, rejected.stderr);
    assert.equal(rejected.value.status, 'rejected');
    assert.match(JSON.stringify(rejected.value), /TRACE_RESULT_INVALID/);
    assert.doesNotMatch(rejected.stderr, /panicked/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
