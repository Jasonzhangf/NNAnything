import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const binary = resolve(process.env.NN_CODE_BIN ?? fileURLToPath(new URL('../dist/bin/nn-code', import.meta.url)));
const model = process.env.NN_CODE_MODEL ?? join(homedir(), '.nn-node/models/nn-code-policy.nnbin');

function runSearch(home, repo, pattern) {
  const started = Date.now();
  const proc = spawnSync(
    binary,
    ['search', '--repo', repo, '--scope', '.', '--pattern', pattern, '--compact', '--db-path', join(home, 'state.db')],
    {
      cwd: home,
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
      env: { HOME: home, PATH: process.env.PATH, NN_CODE_NO_AUTO_DAEMON: '1', NN_CODE_MODEL: model },
    },
  );
  const elapsedMs = Date.now() - started;
  return { proc, elapsedMs };
}

test('literal search bounds memory, snippet length, and runtime on giant single-line JSONL', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'nn-oom-guard-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(repo);

  // Build a ~12 MB single-line JSONL containing 1,500 occurrences of "receiver".
  const chunk = '{"k":"receiver","pad":"' + 'x'.repeat(8192) + '"},';
  const bigLine = '[' + chunk.repeat(1500) + '{}]\n';
  writeFileSync(join(repo, 'huge.jsonl'), bigLine);
  writeFileSync(join(repo, 'small.rs'), 'fn handle(receiver: &str) {}\n');

  const { proc, elapsedMs } = runSearch(home, repo, 'receiver');
  assert.ifError(proc.error);
  assert.ok([0, 2].includes(proc.status), `unexpected exit ${proc.status}: ${proc.stderr}`);
  assert.ok(elapsedMs < 10000, `search took too long: ${elapsedMs}ms`);

  const payload = JSON.parse(proc.stdout);
  assert.ok(payload.matches.length <= 512, `too many matches: ${payload.matches.length}`);
  let totalSnippetBytes = 0;
  for (const m of payload.matches) {
    const snip = String(m.s ?? m.snippet ?? '');
    assert.ok(Buffer.byteLength(snip, 'utf8') <= 4096, `snippet exceeded 4096 bytes: ${Buffer.byteLength(snip, 'utf8')}`);
    totalSnippetBytes += Buffer.byteLength(snip, 'utf8');
  }
  assert.ok(totalSnippetBytes <= 4 * 1024 * 1024, `total snippet bytes exceeded 4MB: ${totalSnippetBytes}`);
  assert.equal(payload.status, 'incomplete', `expected incomplete when truncated, got ${payload.status}`);
  assert.ok(
    Array.isArray(payload.gaps) && payload.gaps.some(g => g.code === 'RG_HIT_LIMIT' || g.code === 'RG_TIMEOUT'),
    `expected truncation gap, got ${JSON.stringify(payload.gaps)}`,
  );
});

test('literal search loose fallback stays bounded on giant single-line JSONL', t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'nn-oom-loose-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(repo);

  const chunk = '{"k":"receiver","pad":"' + 'y'.repeat(8192) + '"},';
  const bigLine = '[' + chunk.repeat(1500) + '{}]\n';
  writeFileSync(join(repo, 'huge.jsonl'), bigLine);

  const { proc, elapsedMs } = runSearch(home, repo, 'absent_xyz_receiver');
  assert.ifError(proc.error);
  assert.ok([1, 2].includes(proc.status), `unexpected exit ${proc.status}: ${proc.stderr}`);
  assert.ok(elapsedMs < 10000, `loose search took too long: ${elapsedMs}ms`);
  assert.ok(Buffer.byteLength(proc.stdout, 'utf8') <= 4 * 1024 * 1024, `stdout too large: ${proc.stdout.length}`);

  const payload = JSON.parse(proc.stdout);
  for (const m of payload.looseMatches ?? []) {
    const snip = String(m.snippet ?? m.s ?? '');
    assert.ok(Buffer.byteLength(snip, 'utf8') <= 4096, `loose snippet exceeded 4096 bytes: ${Buffer.byteLength(snip, 'utf8')}`);
  }
});
