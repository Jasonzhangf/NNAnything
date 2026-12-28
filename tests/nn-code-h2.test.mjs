import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const binary = resolve(process.env.NN_CODE_BIN ?? join(root, 'dist/bin/nn-code'));
const model = process.env.NN_CODE_MODEL ?? join(homedir(), '.nn-node/models/nn-code-policy.nnbin');

function fixture(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nn-h2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  const env = { HOME: dir, PATH: process.env.PATH, NN_CODE_NO_AUTO_DAEMON: '1', NN_CODE_MODEL: model };
  function run(rc, command, scope, args, base = repo, bin = binary) {
    const argv = [command, '--repo', base, '--scope', scope, '--db-path', join(dir, 'state.db'), ...args];
    const p = spawnSync(bin, argv, { cwd: dir, env, encoding: 'utf8', timeout: 15000 });
    assert.ifError(p.error);
    t.diagnostic(JSON.stringify({ bin, argv, rc: p.status, stdout: p.stdout.slice(0, 600), stderr: p.stderr.slice(0, 300) }));
    assert.equal(p.status, rc, p.stdout.slice(0, 600));
    return JSON.parse(p.stdout);
  }
  function regex(rc, pattern, ...flags) {
    return run(rc, 'search', '.', ['--pattern', pattern, '--regex', ...flags]);
  }
  return { dir, repo, env, run, regex };
}

const schema = 'nnanything.nn-code.';
test('list runs with no model anywhere on the lookup path', t => {
  const { dir, run, env } = fixture(t);
  const bin = join(dir, 'isolated/bin/nn-code');
  mkdirSync(join(dir, 'isolated/bin'), { recursive: true });
  copyFileSync(binary, bin);
  delete env.NN_CODE_MODEL;
  const j = run(0, 'symbols', 'lib/core', ['--list', '--compact'], root, bin);
  assert.equal(j.schema, schema + 'symbol-list.v1');
  assert.equal(j.mode, 'deterministic_scan');
  assert.equal(j.symbolCount, j.symbols.length);
  assert.equal(j.truncated, false);
  assert.ok(Array.isArray(j.skippedFiles));
  for (const key of ['model', 'modelScore', 'decisionPath']) assert.ok(!(key in j));
  for (const [name, line] of [['readBit', 42], ['joinBits', 46], ['branch', 78]]) {
    const s = j.symbols.find(x => x.name === name && x.file === 'lib/core/conditions.ts');
    assert.equal(s.line, line);
    assert.ok(s.kind && Number.isInteger(s.col) && s.col > 0);
    assert.equal(s.exported, true);
  }
});

test('missing symbol still rejected without list', t => {
  assert.equal(fixture(t).run(4, 'symbols', 'lib/core', [], root).reasonCode, 'MISSING_SYMBOL');
});

for (const [file, text] of [
  ['a.ts', 'export function visible() {}\nfunction local() {}\n'],
  ['a.rs', 'pub fn visible() {}\nfn local() {}\n'],
  ['a.py', '__all__ = ["visible"]\ndef visible():\n    pass\ndef local():\n    pass\n'],
]) test(`list reports export markers: ${file}`, t => {
  const { symbols } = fixture(t, { [file]: text }).run(0, 'symbols', file, ['--list']);
  assert.equal(symbols.find(s => s.name === 'visible').exported, true);
  assert.equal(symbols.find(s => s.name === 'local').exported, false);
});

test('C++ free function is either listed or explicitly marked partial', t => {
  const j = fixture(t, { 'a.cpp': 'int freeFn() { return 0; }\n', 'a.ts': 'export function ok() {}\n' })
    .run(0, 'symbols', '.', ['--list']);
  assert.ok(j.symbols.some(s => s.name === 'freeFn' && s.file === 'a.cpp') ||
    /a\.cpp/.test(JSON.stringify(j.skippedFiles)) || /cpp|c\+\+/i.test(JSON.stringify(j.partialLanguages)));
});

for (const [flag, count] of [[[], 200], [['--max-results', '1'], 1], [['--max-results', '1000'], 1000]]) {
  test(`list cap ${count}`, t => {
    const text = Array.from({ length: 1001 }, (_, i) => `export function item${i}() {}\n`).join('');
    const j = fixture(t, { 'a.ts': text }).run(0, 'symbols', '.', ['--list', ...flag]);
    assert.equal(j.truncated, true);
    assert.equal(j.symbolCount, count);
    assert.equal(new Set(j.symbols.map(s => s.name)).size, count);
    assert.equal(j.symbols.length, count);
  });
}
for (const [cmd, flags, max] of [['symbols', ['--list'], 1000], ['search', ['--regex', '--pattern', 'x'], 500]]) {
  for (const value of ['0', String(max + 1), '1.5']) test(`${cmd} rejects max-results ${value}`, t => {
    const j = fixture(t, { 'a.ts': 'export function x() {}\n' }).run(4, cmd, '.', [...flags, '--max-results', value]);
    assert.equal(j.reasonCode, 'ARGUMENTS_INVALID');
  });
}

const sample = { 'a.ts': 'readBit\nreadXBit\nreadonly\n' };
test('explicit --word is whole-word, not regex, and preserves commas', t => {
  const { run } = fixture(t, { 'a.txt': 'readXBit\nread.Bit\nread.BitMore\na,b\na\n' });
  const substring = run(0, 'search', '.', ['--pattern', 'read.Bit']);
  assert.deepEqual(substring.matches.map(m => m.line), [2, 3]);
  for (const [pattern, line] of [['read.Bit', 2], ['a,b', 4]]) {
    const j = run(0, 'search', '.', ['--pattern', pattern, '--word']);
    assert.deepEqual(j.matches.map(m => m.line), [line]);
  }
});

test('original lib example: real rg requires at least one intervening character', t => {
  const pattern = 'read.{1,4}Bit';
  const rg = spawnSync('rg', ['--no-config', '-e', pattern, 'lib'], { cwd: root, encoding: 'utf8' });
  t.diagnostic(`rg --no-config -e '${pattern}' lib: rc=${rg.status} stdout=${rg.stdout}`);
  assert.equal(rg.status, 1, rg.stderr);
  const j = fixture(t).run(1, 'search', 'lib', ['--pattern', pattern, '--regex', '--compact'], root);
  assert.equal(j.pattern, pattern);
  assert.deepEqual(j.matches, []);
  assert.ok(!('looseMatches' in j));
});

test('real rg comma quantifier matches only readXBit with compact context', t => {
  const j = fixture(t, sample).regex(0, 'read.{1,4}Bit', '--compact', '--context-lines', '1');
  assert.equal(j.compact, true);
  assert.equal(j.pattern, 'read.{1,4}Bit');
  assert.deepEqual(j.matches.map(m => [j.files[m.f], m.l, m.c]), [['a.ts', 2, 1]]);
  const [m] = j.matches;
  if (m.contextStatus !== 'digest_unavailable') assert.deepEqual(m.contextLines, ['readBit', 'readXBit', 'readonly']);
});

test('zero lower bound actually finds readBit in lib', t => {
  const j = fixture(t).run(0, 'search', 'lib', ['--pattern', 'read.{0,4}Bit', '--regex'], root);
  assert.ok(j.matches.some(m => m.file === 'lib/core/conditions.ts' && m.line === 42));
  assert.ok(j.matches.every(m => /read.{0,4}Bit/.test(m.snippet)));
});

test('invalid regex', t => assert.equal(fixture(t, sample).regex(4, 'read([').reasonCode, 'INVALID_REGEX'));

function interrupted(j, code) {
  assert.equal(j.matchTruncated, true);
  assert.ok(j.gaps.some(g => g.code === code));
}
for (const [kind, script] of [['IO', 'echo "fixture: Permission denied" >&2; exit 2'], ['timeout', 'exec /bin/sleep 11']]) {
  test(`rg argv and ${kind}`, t => {
    const { dir, env, regex } = fixture(t, sample);
    writeFileSync(join(dir, 'rg'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/args"\n${script}\n`, { mode: 0o755 });
    env.NN_RG_BIN = join(dir, 'rg');
    const pattern = 'read.{1,4}Bit|two words';
    const j = regex(kind === 'IO' ? 4 : 2, pattern);
    if (kind === 'IO') {
      assert.equal(j.reasonCode, 'SEARCH_RG_FAILED');
      assert.match(j.message, /Permission denied/);
    } else interrupted(j, 'RG_TIMEOUT');
    const args = readFileSync(join(dir, 'args'), 'utf8').split('\n');
    assert.ok(args.includes(pattern));
    assert.ok(!args.includes('-L') && !args.includes('--follow'));
  });
}

test('single giant matching line trips byte cap without reaching hit cap', t => {
  interrupted(fixture(t, { 'large.txt': 'target' + 'z'.repeat(6 * 1024 * 1024) + '\n' }).regex(2, 'target'), 'RG_HIT_LIMIT');
});
for (const [flags, n] of [[[], 100], [['--max-results', '1'], 1], [['--max-results', '500'], 500]]) {
  test(`regex truncates at ${n} only on overflow`, t => {
    const { regex, repo } = fixture(t, { 'a.txt': 'hit\n'.repeat(n + 1) });
    const j = regex(2, 'hit', ...flags);
    interrupted(j, 'RG_HIT_LIMIT');
    assert.equal(j.matches.length, n);
    writeFileSync(join(repo, 'a.txt'), 'hit\n'.repeat(n));
    assert.equal(regex(0, 'hit', ...flags).matches.length, n);
  });
}

for (const cmd of ['search', 'symbols']) test(`${cmd} never follows file or directory links`, t => {
  const { dir, repo, run, regex } = fixture(t, { 'ok.ts': 'export function markerOk() {}\n' });
  mkdirSync(join(dir, 'outside'));
  writeFileSync(join(dir, 'outside/link.ts'), 'export function markerOutside() {}\n');
  for (const path of ['outside', 'outside/link.ts']) symlinkSync(join(dir, path), join(repo, path.split('/').at(-1)));
  const rows = cmd === 'search' ? regex(0, 'marker').matches : run(0, cmd, '.', ['--list']).symbols;
  assert.deepEqual(rows.map(r => r.file), ['ok.ts']);
});

const discover = ['--symbol', 'probe'];
const ts = 'export function probe() {}\n';
const mixed = { 'a.ts': ts, 'b.tsx': ts, 'c.js': ts, 'd.jsx': ts, 'e.mjs': ts, 'f.cjs': 'function probe() {}\n', 'g.rs': 'pub fn probe() {}\n', 'skip.xyz': 'probe\n' };
test('mixed directory: correct owner and exactly one verified site per source', t => {
  const j = fixture(t, mixed).run(0, 'discover-verify', '.', discover);
  assert.equal(j.schema, schema + 'multi-lang-batch.v1');
  assert.deepEqual(j.resultsByLanguage.map(r => r.language).sort(), ['js', 'rust', 'ts']);
  assert.deepEqual(j.skippedExtensions.map(x => x.replace(/^\./, '')), ['xyz']);
  const sites = j.resultsByLanguage.flatMap(r => r.verifiedMatches.map(m => `${r.language}:${m.file}:${m.line}:${m.col}`));
  assert.deepEqual(sites.sort(), ['js:c.js:1:17', 'js:d.jsx:1:17', 'js:e.mjs:1:17', 'js:f.cjs:1:10', 'rust:g.rs:1:8', 'ts:a.ts:1:17', 'ts:b.tsx:1:17']);
  assert.equal(j.totalVerified, sites.length);
});
for (const [name, files, flags] of [['single', { 'a.ts': ts }, []], ['language', mixed, ['--language', 'ts']], ['anchor', mixed, ['--anchor-file', 'a.ts', '--anchor-line', '1']]]) {
  test(`${name}: retain single-language schema`, t => {
    const j = fixture(t, files).run(0, 'discover-verify', '.', [...discover, ...flags]);
    assert.equal(j.schema, schema + 'single-table.v1');
    assert.equal(j.language, 'ts');
  });
}
test('unsupported directory', t => {
  assert.equal(fixture(t, { 'test.xyz': ts }).run(4, 'discover-verify', '.', discover).reasonCode, 'NO_SUPPORTED_LANGUAGE_FILES');
});
for (const [symbol, rc] of [['absent', 1], ['probe', 0]]) test(`mixed aggregation: ${symbol}`, t => {
  const j = fixture(t, { 'a.ts': ts, 'b.rs': 'fn other() {}\n' }).run(rc, 'discover-verify', '.', ['--symbol', symbol]);
  assert.equal(j.totalVerified, rc === 1 ? 0 : 1);
});

const flow = 'function caller(): number {\n  let amount = 1;\n  amount = 2;\n  amount += 3;\n  return amount;\n}\n';
const args = ['--language', 'ts', '--symbol', 'amount', '--direction', 'sink', '--full'];
test('C and headers are either assigned or explicitly skipped', t => {
  const j = fixture(t, { 'a.ts': ts, 'b.rs': 'fn other() {}\n', 'c.c': 'struct probe { int x; };\n', 'd.h': 'struct probe { int x; };\n' })
    .run(0, 'discover-verify', '.', discover);
  for (const ext of ['c', 'h']) {
    const skipped = j.skippedExtensions.some(x => x.replace(/^\./, '') === ext);
    const owners = j.resultsByLanguage.filter(r => r.verifiedMatches.some(m => m.file.endsWith('.' + ext)));
    assert.equal(Number(skipped) + owners.length, 1);
  }
});

test('incomplete language outranks not_found in batch', t => {
  const j = fixture(t, { 'flow.ts': flow, 'b.rs': 'fn other() {}\n' })
    .run(2, 'value-flow', '.', ['--symbol', 'amount', '--direction', 'sink']);
  assert.equal(j.schema, schema + 'multi-lang-batch.v1');
  assert.equal(j.totalVerified, 0);
  assert.deepEqual(j.resultsByLanguage.map(r => r.status).sort(), ['incomplete', 'not_found']);
});

const position = m => [m.line, m.col];
test('default local flow still requires an anchor', t => {
  const j = fixture(t, { 'flow.ts': flow }).run(2, 'value-flow', 'flow.ts', args);
  assert.equal(j.terminalReason, 'BLOCKING_SITE_GAP_PRESENT');
  assert.deepEqual(j.verifiedMatches, []);
  assert.deepEqual(j.gaps.map(g => [...position(g), g.code]), [[4, 3, 'VALUE_FLOW_LOCAL_ANCHOR_REQUIRED'], [5, 10, 'VALUE_FLOW_LOCAL_ANCHOR_REQUIRED']]);
  assert.ok(!j.resolvedAnchor);
});
test('unique declaration resolves and verifies the same sink sites', t => {
  const j = fixture(t, { 'flow.ts': flow }).run(0, 'value-flow', 'flow.ts', [...args, '--auto-anchor']);
  assert.deepEqual(j.resolvedAnchor, { file: 'flow.ts', line: 2, col: 7, autoResolved: true });
  assert.deepEqual(j.verifiedMatches.map(position), [[4, 3], [5, 10]]);
});
test('two bindings report both declarations without guessing', t => {
  const j = fixture(t, { 'flow.ts': flow + flow.replace('caller', 'other') }).run(2, 'value-flow', 'flow.ts', [...args, '--auto-anchor']);
  assert.ok(!j.resolvedAnchor);
  assert.deepEqual(j.verifiedMatches, []);
  assert.deepEqual(j.candidateAnchors.map(a => [a.file, ...position(a), a.snippet.trim()]).sort(), [2, 8].map(line => ['flow.ts', line, 7, 'let amount = 1;']));
});

for (const flags of [[], ['--regex']]) test(`snapshot context ${flags[0] ?? 'literal'}`, t => {
  const lines = ['// a', '// b', '  fn needle() {}', '// c', '// d'];
  const { run } = fixture(t, { 'a.rs': lines.join('\n') });
  const [hit] = run(0, 'search', '.', ['--pattern', 'needle', ...flags, '--context-lines', '2']).matches;
  assert.notEqual(hit.contextStatus, 'digest_unavailable');
  assert.deepEqual(hit.contextLines, lines);
});

test('snapshot context respects per-hit and shared budgets', t => {
  const text = ['// pad\n'.repeat(50), '// needle\n'.repeat(12), '// pad\n'.repeat(50)].join('');
  const { run } = fixture(t, { 'a.rs': text });
  const result = run(0, 'search', '.', ['--pattern', 'needle', '--context-lines', '40']);
  const counts = result.matches.map(hit => hit.contextLines?.length ?? 0);
  assert.ok(counts.every(count => count <= 40));
  assert.equal(counts.reduce((a, b) => a + b), 400);
  assert.equal(result.contextTruncated, true);
});

const signature = `pub async fn long_task<T>(
    a: T,
    b: usize,
    c: usize,
    d: usize,
) -> usize
where
    T: Fn() -> usize,
{
    a() + b + c + d
}
`;
for (const [status, text] of [['ok', signature], ['span_unavailable', signature.replace('{', '\n'.repeat(65) + '{')]]) {
  test(`snapshot body ${status}`, t => {
    const { run } = fixture(t, { 'a.rs': text });
    const [hit] = run(0, 'symbols', 'a.rs', ['--symbol', 'long_task', '--declarations-only', '--include-body']).verifiedMatches;
    assert.equal(hit.bodyStatus, status);
    assert.equal(hit.bodyTruncated, false);
    if (status === 'ok') {
      assert.equal(hit.bodyEndLine, 11);
      assert.equal(hit.body, text);
    } else assert.equal(hit.body, undefined);
  });
}

for (const [file, head, tail] of [
  ['a.ts', 'export function task<T>(', 'a: T): { value: T } {\n  return { value: a };\n}'],
  ['a.swift', 'func task<T>(', '_ a: T) -> T {\n  return a\n}'],
  ['a.cpp', 'int task(', 'int a) {\n  return a;\n}'],
]) test(`snapshot long signature ${file}`, t => {
  const text = head + '\n'.repeat(8) + tail;
  const { run } = fixture(t, { [file]: text });
  const [hit] = run(0, 'symbols', file, ['--symbol', 'task', '--declarations-only', '--include-body']).verifiedMatches;
  assert.equal(hit.body, text);
  assert.equal(hit.bodyStatus, 'ok');
});

test('search episodes distinguish rg-literal-receipt from rg-regex-receipt without touching flywheel exclusion', t => {
  const { dir, run } = fixture(t, { 'a.ts': 'export function needle() {}\n' });
  run(0, 'search', '.', ['--pattern', 'needle']);
  run(0, 'search', '.', ['--pattern', 'needle', '--regex']);
  run(0, 'search', '.', ['--pattern', 'needle', '--word']);
  const db = join(dir, 'state.db');
  const sql = "SELECT e.query_kind, e.model_id, e.model_blake3, e.flywheel_queued, r.op FROM episodes e JOIN receipts r USING(run_id) ORDER BY e.started_at_ms, e.run_id";
  const out = spawnSync('sqlite3', ['-json', db, sql], { encoding: 'utf8' });
  assert.ifError(out.error);
  assert.equal(out.status, 0, out.stderr);
  const rows = JSON.parse(out.stdout);
  assert.deepEqual(rows.map(r => [r.model_id, r.model_blake3, r.flywheel_queued, r.op]), [
    ['rg-literal-receipt', 'literal', 0, 'RG_EXACT'],
    ['rg-regex-receipt', 'regex', 0, 'RG_REGEX'],
    ['rg-literal-receipt', 'literal', 0, 'RG_EXACT'],
  ]);
  for (const row of rows) assert.equal(row.query_kind, 'symbols');
});

for (const [flag, upstream, pattern, args] of [
  ['--files-only', '-l', 'foo', ['-F']],
  ['--count', '-c', 'foo', ['-F']],
  ['--multiline', '-U', 'foo\\nbar', []],
]) test(`search ${flag} mirrors rg ${upstream} and preserves receipts`, t => {
  const { dir, repo, run } = fixture(t, { 'a:x.txt': 'foo foo\nbar\nfoo\n', 'b.txt': 'foo\n' });
  const regex = !args.length;
  const expected = spawnSync('rg', ['--no-config', upstream, ...args, '-e', pattern, '.'], { cwd: repo, encoding: 'utf8' });
  assert.equal(expected.status, 0);
  const j = run(0, 'search', '.', ['--pattern', pattern, flag, ...(regex ? ['--regex'] : [])]);
  const actual = j.matches.flatMap(m => regex ? m.snippet.split('\n').map(line => `./${m.file}:${line}`) : ['./' + m.file + (flag === '--count' ? ':' + m.count : '')]);
  const lines = expected.stdout.trimEnd().split('\n');
  assert.deepEqual(regex ? actual : actual.sort(), regex ? lines : lines.sort());
  assert.equal(j.executionTrace[{ '-l': 'filesOnly', '-c': 'count', '-U': 'multiline' }[upstream]], true);
  const db = spawnSync('sqlite3', [join(dir, 'state.db'), 'select op,model_id,flywheel_queued from episodes join receipts using(run_id)'], { encoding: 'utf8' });
  assert.equal(db.stdout.trim(), regex ? 'RG_REGEX|rg-regex-receipt|0' : 'RG_EXACT|rg-literal-receipt|0');
  assert.equal(run(1, 'search', '.', ['--pattern', 'absent', flag]).matchCount, 0);
});

for (const [flag, native, extra] of [
  ['--files-only', '-l', []], ['--count', '-c', []], ['--multiline', '-U', ['--regex']],
]) test(`directory defaults ${flag} match native traversal`, t => {
  const text = 'foo\nbar\nfoo\n';
  const { repo, env, run } = fixture(t, {
    'visible.ts': text, '.hidden.txt': text, 'ignored.txt': text, 'keep.log': text,
    '.gitignore': 'ignored.txt\n',
  });
  mkdirSync(join(repo, '.git'));
  for (const pattern of [extra.length ? 'foo\\nbar' : 'foo', 'absent']) {
    const ref = spawnSync('rg', ['--no-config', native, '-e', pattern, '.'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(ref.status, Number(pattern === 'absent'), ref.stderr);
    const args = ['--pattern', pattern, flag, ...extra];
    const result = run(ref.status, 'search', '.', args);
    const rows = result.matches.flatMap(m => extra.length
      ? m.snippet.split('\n').map(line => `./${m.file}:${line}`)
      : [`./${m.file}` + (native === '-c' ? `:${m.count}` : '')]);
    assert.deepEqual(rows.sort(), ref.stdout.split('\n').filter(Boolean).sort());
    assert.deepEqual(run(ref.status, 'search', '.', [...args, '--language', 'ts']).matches.map(m => m.file),
      ref.status ? [] : ['visible.ts']);
  }
});

test('search summary conflicts, regex errors, and streaming limits', t => {
  const { run } = fixture(t, { a: 'foo\n', b: 'foo\n', big: 'foo' + 'x'.repeat(4194304) });
  const query = (rc, ...args) => run(rc, 'search', '.', ['--pattern', 'foo', ...args]);
  for (const args of [['--count', '--files-only'], ['--files-only', '--context-lines', '1'], ['--count', '--context-lines', '1'], ['--pre', 'echo']]) {
    assert.equal(query(4, ...args).reasonCode, 'ARGUMENTS_INVALID');
  }
  assert.equal(run(4, 'search', '.', ['--regex', '--multiline', '--count', '--pattern', '[']).reasonCode, 'INVALID_REGEX');
  assert.equal(query(2, '--files-only', '--max-results', '1').matchCount, 1);
  assert.equal(run(2, 'search', 'big', ['--multiline', '--pattern', 'foo']).matchTruncated, true);
  assert.deepEqual(run(0, 'search', 'a', ['--count', '--pattern', 'foo', '--context-lines', '0']).matches, [{ file: 'a', count: 1 }]);
});
