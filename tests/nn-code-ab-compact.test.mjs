import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN = resolve(
  process.env.NN_CODE_TEST_BIN
    ?? process.env.NN_CODE_BIN
    ?? join(ROOT, 'dist/bin/nn-code'),
);
const HUMANAGENT = '/Volumes/extension/code/humanagent';

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'nn-code-ab-compact-'));
  try {
    return fn(join(dir, 'state.sqlite3'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function run(args, dbPath) {
  const proc = spawnSync(BIN, [...args, '--db-path', dbPath], {
    cwd: ROOT,
    env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: '1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.ifError(proc.error);
  return {
    status: proc.status,
    stdout: proc.stdout,
    stderr: proc.stderr,
    json: proc.stdout.trim() ? JSON.parse(proc.stdout) : null,
  };
}

test('search --compact on achieved omits trace/schema/provenance/gaps and uses files[] + {f,l,c,s}', () => {
  withTempDb((db) => {
    const res = run([
      'search',
      '--repo', ROOT,
      '--scope', 'lib/core/conditions.ts',
      '--pattern', 'readBit',
      '--compact',
    ], db);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const j = res.json;
    assert.equal(j.compact, true);
    assert.equal(j.compactFormat, 'short_keys_indexed');
    assert.equal(j.status, 'achieved');
    assert.ok(!('executionTrace' in j), 'achieved compact search must omit executionTrace');
    assert.ok(!('schema' in j), 'achieved compact search must omit schema');
    assert.ok(!('provenanceCommand' in j), 'achieved compact search must omit provenanceCommand');
    assert.ok(!('gaps' in j), 'achieved compact search must omit empty gaps');
    assert.ok(Array.isArray(j.files) && j.files.length === 1);
    assert.equal(j.files[0], 'lib/core/conditions.ts');
    assert.ok(j.matchCount >= 1 && j.matches.length === j.matchCount);
    const m = j.matches[0];
    assert.equal(typeof m.f, 'number');
    assert.equal(j.files[m.f], 'lib/core/conditions.ts');
    assert.equal(typeof m.l, 'number');
    assert.equal(typeof m.c, 'number');
    assert.equal(typeof m.s, 'string');
    assert.ok(!('file' in m) && !('line' in m) && !('col' in m) && !('snippet' in m));
  });
});

test('search --compact on not_found retains executionTrace', () => {
  withTempDb((db) => {
    const res = run([
      'search',
      '--repo', ROOT,
      '--scope', 'lib/core/conditions.ts',
      '--pattern', 'definitely_absent_token_xyz_123',
      '--compact',
    ], db);
    assert.equal(res.status, 1, res.stderr + res.stdout);
    const j = res.json;
    assert.equal(j.compact, true);
    assert.equal(j.status, 'not_found');
    assert.ok(j.executionTrace && j.executionTrace.backend === 'rg', `not_found compact search must retain executionTrace: ${res.stdout}`);
  });
});

test('search (non-compact) retains full file, line, col, snippet, and executionTrace', () => {
  withTempDb((db) => {
    const res = run([
      'search',
      '--repo', ROOT,
      '--scope', 'lib/core/conditions.ts',
      '--pattern', 'readBit',
    ], db);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const j = res.json;
    assert.ok(!j.compact);
    assert.ok(j.executionTrace && j.executionTrace.backend === 'rg');
    assert.ok(j.matches.length >= 1);
    const m = j.matches[0];
    assert.equal(m.file, 'lib/core/conditions.ts');
    assert.equal(typeof m.line, 'number');
    assert.equal(typeof m.col, 'number');
    assert.equal(typeof m.snippet, 'string');
  });
});

test('symbols --compact encodes indexed dicts and shrinks handle_kernel_tool well below 30,699 chars', () => {
  withTempDb((db) => {
    const full = run([
      'symbols',
      '--repo', HUMANAGENT,
      '--scope', 'crates/ha-runtime/src/dispatch',
      '--language', 'rust',
      '--symbol', 'handle_kernel_tool',
    ], db);
    assert.equal(full.status, 0, full.stderr + full.stdout.slice(0, 500));

    const compact = run([
      'symbols',
      '--repo', HUMANAGENT,
      '--scope', 'crates/ha-runtime/src/dispatch',
      '--language', 'rust',
      '--symbol', 'handle_kernel_tool',
      '--compact',
    ], db);
    assert.equal(compact.status, 0, compact.stderr + compact.stdout.slice(0, 500));
    const j = compact.json;
    assert.equal(j.compact, true);
    assert.equal(j.compactFormat, 'short_keys_indexed');
    assert.equal(j.status, 'achieved');
    assert.ok(!('executionTrace' in j));
    assert.ok(!('schema' in j));
    assert.ok(!('provenanceCommand' in j));
    assert.ok(!('gaps' in j));
    assert.ok(Array.isArray(j.files) && j.files.length >= 1);
    assert.ok(Array.isArray(j.kinds) && j.kinds.length >= 1);
    assert.equal(j.verifiedCount, full.json.verifiedCount);
    console.log('handle_kernel_tool dispatch symbols bytes:', full.stdout.length, '->', compact.stdout.length);
    assert.ok(
      compact.stdout.length < 3_000,
      `compact stdout (${compact.stdout.length}) must shrink drastically below 30,699 chars`,
    );
    assert.ok(compact.stdout.length < full.stdout.length);
    // Decode every match back and verify exact parity with non-compact output.
    const decodedCompact = j.verifiedMatches.map((m) => [
      j.files[m.f],
      m.l,
      m.c,
      j.kinds[m.k],
      m.fn !== undefined ? j.callers[m.fn] : null,
    ]);
    const expectedFull = full.json.verifiedMatches.map((m) => [
      m.file,
      m.line,
      m.col,
      m.kind,
      m.caller ?? null,
    ]);
    assert.deepEqual(decodedCompact, expectedFull);

    // Also verify full crate scope (incomplete due to 2 macro gaps) retains parity and shrinks sharply.
    const crateFull = run([
      'symbols',
      '--repo', HUMANAGENT,
      '--scope', 'crates/ha-runtime',
      '--language', 'rust',
      '--symbol', 'handle_kernel_tool',
    ], db);
    const crateCompact = run([
      'symbols',
      '--repo', HUMANAGENT,
      '--scope', 'crates/ha-runtime',
      '--language', 'rust',
      '--symbol', 'handle_kernel_tool',
      '--compact',
    ], db);
    // BUG-proj-cb4a27fd-0018: opaque Rust macro-context gaps return status=0 with incomplete/coverageComplete=false
    assert.equal(crateFull.status, 0);
    assert.equal(crateCompact.status, 0);
    assert.equal(crateFull.json.status, 'incomplete');
    assert.equal(crateFull.json.coverageComplete, false);
    assert.equal(crateCompact.json.verifiedCount, crateFull.json.verifiedCount);
    console.log('handle_kernel_tool ha-runtime symbols bytes:', crateFull.stdout.length, '->', crateCompact.stdout.length);
    assert.ok(crateCompact.stdout.length < 20_000 && crateCompact.stdout.length < crateFull.stdout.length);
  });
});

test('Q6 ontology_gates.rs recovers all 67 handle_kernel_tool sites including lines after 6258 continuation', () => {
  withTempDb((db) => {
    const res = run([
      'symbols',
      '--repo', HUMANAGENT,
      '--scope', 'crates/ha-runtime/tests/ontology_gates.rs',
      '--language', 'rust',
      '--symbol', 'handle_kernel_tool',
      '--compact',
    ], db);
    assert.equal(res.status, 0, res.stderr + res.stdout.slice(0, 500));
    const j = res.json;
    const lines = j.verifiedMatches.map((m) => m.l);
    console.log('Q6 ontology_gates.rs verifiedCount:', j.verifiedCount, 'max line:', Math.max(...lines));
    assert.equal(j.verifiedCount, 67, `expected 67 handle_kernel_tool matches in ontology_gates.rs, got ${j.verifiedCount}`);
    const after6258 = lines.filter((l) => l > 6258);
    assert.equal(after6258.length, 13, `expected 13 matches after line 6258, got ${after6258.length}: ${JSON.stringify(after6258)}`);
    // humanagent HEAD=d166bc83b: ontology_gates.rs c-dispatch-imp (6357->6361), c-child-close (6942->6951).
    assert.ok(lines.includes(6361), `expected line 6361 in ${JSON.stringify(after6258)}`);
    assert.ok(lines.includes(6951), `expected line 6951 in ${JSON.stringify(after6258)}`);
  });
});

test('--direction is rejected with RC=4 ARGUMENTS_INVALID on non-direction subcommands', () => {
  withTempDb((db) => {
    for (const args of [
      ['search', '--repo', ROOT, '--scope', 'lib/core/conditions.ts', '--pattern', 'readBit', '--direction', 'origin'],
      ['symbols', '--repo', ROOT, '--scope', 'lib/core/conditions.ts', '--symbol', 'readBit', '--direction', 'callers'],
      ['discover-verify', '--repo', ROOT, '--scope', 'lib/core/conditions.ts', '--symbol', 'readBit', '--direction', 'sink'],
      ['query', '--repo', ROOT, '--scope', 'lib/core/conditions.ts', '--symbol', 'readBit', '--direction', 'both'],
    ]) {
      const res = run(args, db);
      assert.equal(res.status, 4, `${args[0]} must reject --direction: ${res.stdout}`);
      assert.equal(res.json?.reasonCode, 'ARGUMENTS_INVALID', res.stdout);
    }
  });
});
