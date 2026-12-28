import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const binary = resolve(process.env.NN_CODE_BIN ?? fileURLToPath(new URL('../dist/bin/nn-code', import.meta.url)));
const model = process.env.NN_CODE_MODEL ?? join(homedir(), '.nn-node/models/nn-code-policy.nnbin');

function fixture(t, file, source) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'nn-rg-trace-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, file), source);
  function run(rc, command, scope, ...options) {
    const argv = [command, '--repo', repo, '--scope', scope, '--db-path', join(home, 'state.db'), ...options];
    const p = spawnSync(binary, argv, {
      cwd: home, encoding: 'utf8', timeout: 15000,
      env: { HOME: home, PATH: process.env.PATH, NN_CODE_NO_AUTO_DAEMON: '1', NN_CODE_MODEL: model },
    });
    assert.ifError(p.error);
    assert.equal(p.status, rc, `${p.stderr}\n${p.stdout.slice(0, 600)}`);
    return JSON.parse(p.stdout);
  }
  return { repo, run };
}

const modes = {
  literal_substring: { cli: [], flags: ['-F'] },
  literal_word: { cli: ['--word'], flags: ['-F', '-w'] },
  regex: { cli: ['--regex'] },
};
const exits = { achieved: 0, not_found: 1, incomplete: 2 };
const file = 'a.rs';
const cases = [
  ['写作', '// 恢复写作页', 'literal_substring', 'achieved', 1],
  ['fn ', 'fn alpha() {}', 'literal_substring', 'achieved', 1],
  ['faction_asset', 'fn faction_assets() {}', 'literal_substring', 'achieved', 1],
  ['faction_asset', 'fn faction_assets() {}', 'literal_word', 'not_found', 0],
  ['faction_asset', 'fn faction_asset() {}', 'literal_word', 'achieved', 1],
  ['^fn a[a-z]+', 'fn alpha() {}', 'regex', 'achieved', 1],
  ['absent', 'fn alpha() {}', 'literal_substring', 'not_found', 0],
  ['token', '// token\n'.repeat(513), 'literal_substring', 'incomplete', 512],
];
for (const [pattern, source, mode, status, count] of cases) {
  test(`search ${mode} ${JSON.stringify(pattern)}: ${status}`, t => {
    const { repo, run } = fixture(t, file, source);
    const { cli, flags } = modes[mode];
    const result = run(exits[status], 'search', file, '--pattern', pattern, ...cli);
    assert.equal(result.status, status);
    assert.equal(result.pattern, pattern);
    assert.equal(result.matchCount, count);
    assert.equal(result.matches.length, count);
    if (count) {
      assert.equal(result.matches[0].file, file);
      assert.equal(result.matches[0].snippet, source.split('\n')[0]);
    }
    if (status === 'incomplete') assert.deepEqual(result.gaps, [{ code: 'RG_HIT_LIMIT' }]);
    const args = mode === 'regex'
      ? ['--no-config', '--json', '--line-buffered', '--no-config', '-e', pattern, '--', join(repo, file)]
      : ['--json', '--line-number', '--column', '--no-messages', '--no-config', ...flags, '--', pattern, file];
    assert.deepEqual(result.executionTrace, {
      backend: 'rg', mode, args, resolvedScopes: [file], languageGlobs: [],
      filesOnly: false, count: false, multiline: false,
      respectsGitignore: false, hiddenIncluded: true, rgExitCode: count ? 0 : 1,
    });
  });
}

test('explicit ignored and hidden file scopes match argv behavior', t => {
  const { repo, run } = fixture(t, 'visible.rs', 'needle visible\n');
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.gitignore'), 'ignored.rs\n');
  writeFileSync(join(repo, '.hidden.rs'), 'needle hidden\n');
  writeFileSync(join(repo, 'ignored.rs'), 'needle ignored\n');
  for (const file of ['.hidden.rs', 'ignored.rs']) {
    const result = run(0, 'search', file, '--pattern', 'needle');
    assert.deepEqual(result.matches.map(hit => hit.file), [file]);
    assert.equal(result.executionTrace.respectsGitignore, false);
    assert.equal(result.executionTrace.hiddenIncluded, true);
  }
});

test('explicit language glob trace matches observed hidden and gitignored files', t => {
  const { repo, run } = fixture(t, 'vis.rs', 'needle visible\n');
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.gitignore'), 'ignored.rs\n');
  writeFileSync(join(repo, '.hidden.rs'), 'needle hidden\n');
  writeFileSync(join(repo, 'ignored.rs'), 'needle ignored\n');
  const result = run(0, 'search', '.', '--language', 'rust', '--pattern', 'needle');
  assert.deepEqual(result.matches.map(hit => hit.file).sort(), ['.hidden.rs', 'ignored.rs', 'vis.rs']);
  assert.equal(result.executionTrace.respectsGitignore, false);
  assert.equal(result.executionTrace.hiddenIncluded, true);
  assert.deepEqual(result.executionTrace.languageGlobs, ['*.rs']);
});

test('explicit language glob facts agree when no hidden or ignored paths exist', t => {
  const { repo, run } = fixture(t, 'vis.rs', 'needle visible\n');
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.gitignore'), 'ignored.rs\n');
  const result = run(0, 'search', '.', '--language', 'rust', '--pattern', 'needle');
  assert.deepEqual(result.matches.map(hit => hit.file), ['vis.rs']);
  assert.equal(result.executionTrace.respectsGitignore, false);
  assert.equal(result.executionTrace.hiddenIncluded, true);
});

for (const declarationsOnly of [true, false]) {
  test(`symbols not_found records real steps (declarationsOnly=${declarationsOnly})`, t => {
    const { run } = fixture(t, 'a.ts', 'export function alpha() {}\n');
    const result = run(1, 'symbols', '.', '--language', 'ts', '--symbol', 'absent',
      ...(declarationsOnly ? ['--declarations-only'] : []));
    assert.equal(result.status, 'not_found');
    const trace = result.executionTrace;
    assert.ok(trace, 'missing neural executionTrace');
    assert.equal(trace.declarationsOnly, declarationsOnly);
    assert.equal(trace.astVerifiedSites, 0);
    assert.deepEqual(trace.steps.map(({ op, scope, rgExitCode }) => ({ op, scope, rgExitCode })),
      [{ op: 'RG_EXACT', scope: '.', rgExitCode: 1 }]);
  });
}
