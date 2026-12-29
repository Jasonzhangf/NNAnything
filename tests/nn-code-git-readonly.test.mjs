import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Compile the actual module, with the composition root's actual path helpers.
// No product entry point or database is replaced or written by this consumer.
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = mkdtempSync('/Volumes/extension/playground/proj-cb4a27fd/git-readonly-consumer-');
const repo = join(root, 'repo');
const binary = join(root, 'consumer');
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
function git(...args) { return execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim(); }
function call(args, extraEnv = {}) {
  const result = spawnSync(binary, [repo, ...args], { env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 20000, maxBuffer: 200000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trimEnd().split('\n');
  if (lines[0] === 'ERR') return { error: lines.slice(1).join('\n') };
  const decode = s => Buffer.from(s ?? '', 'hex').toString('utf8');
  return { code: Number(lines[1]), exit: Number(lines[2]), truncated: lines[3] === 'true', status: lines[4], stdout: decode(lines[5]), stderr: decode(lines[6]), argv: lines.slice(7).map(decode) };
}
function request(subcmd, ...args) { return call(['request', subcmd, '--repo', repo, ...args]); }
let base;
test.before(() => {
  mkdirSync(repo);
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/fixture');
  writeFileSync(join(repo, 'sample.txt'), 'first\nsecond\nthird\n');
  writeFileSync(join(repo, 'large.txt'), 'unchanged\n');
  git('add', '.'); git('commit', '-qm', 'fixture base');
  base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', base);
  writeFileSync(join(repo, 'sample.txt'), 'first\ncommitted\nthird\n');
  git('add', '.'); git('commit', '-qm', 'fixture next');
  writeFileSync(join(repo, 'sample.txt'), 'first\nworking\nthird\n');
  const helpers = readFileSync(join(project, 'scripts/native/rg_exec.rs'), 'utf8');
  const start = helpers.indexOf('pub fn verify_confined_rel_path(');
  const end = helpers.indexOf('pub fn record_file_blob(', start);
  assert.ok(start >= 0 && end > start);
  const source = `use std::{fs,path::{Path,PathBuf}};
${helpers.slice(start, end)}
#[path=${JSON.stringify(join(project, 'scripts/native/git_readonly.rs'))}] mod git_readonly;
fn hex(s: &str) -> String { s.as_bytes().iter().map(|b| format!("{b:02x}")).collect() }
fn main() {
 let a: Vec<String> = std::env::args().skip(1).collect();
 let result = if a[1] == "ranges" { git_readonly::diff_ranges(Path::new(&a[0]), &a[2], &a[3], &a[4..]) }
 else { git_readonly::GitRequest::parse(&a[2..]).and_then(|r| r.execute()) };
 match result { Ok(o) => { println!("OK\\n{}\\n{}\\n{}\\n{}\\n{}\\n{}",o.result_code(),o.exit_code,o.truncated,o.status(),hex(&o.stdout),hex(&o.stderr)); for a in o.argv { println!("{}",hex(&a)); } }, Err(e) => println!("ERR\\n{e}") }
}`;
  writeFileSync(join(root, 'consumer.rs'), source);
  execFileSync('rustc', ['--edition=2021', '-Awarnings', join(root, 'consumer.rs'), '-o', binary], { encoding: 'utf8' });
});
test.after(() => rmSync(root, { recursive: true }));

test('real refs distinguish committed head and empty-head working tree; missing origin/main never falls back', () => {
  const committed = call(['ranges', 'origin/main', 'HEAD', 'sample.txt']);
  assert.equal(committed.code, 0); assert.match(committed.stdout, /\+committed/); assert.doesNotMatch(committed.stdout, /\+working/);
  const working = call(['ranges', 'origin/main', '', 'sample.txt']);
  assert.equal(working.code, 0); assert.match(working.stdout, /@@ -2 \+2 @@/); assert.match(working.stdout, /\+working/);
  git('update-ref', '-d', 'refs/remotes/origin/main');
  try {
    const missing = call(['ranges', 'origin/main', '', 'sample.txt']);
    assert.equal(missing.code, 4); assert.notEqual(missing.exit, 0); assert.equal(missing.stdout, ''); assert.match(missing.stderr, /origin\/main/);
  } finally { git('update-ref', 'refs/remotes/origin/main', base); }
});

test('all five read-only commands use real repository observations', () => {
  assert.match(request('status').stdout, / M sample.txt/);
  assert.match(request('diff', '--path', 'sample.txt').stdout, /\+working/);
  const log = request('log', '--max-entries', '1'); assert.equal(log.code, 0); assert.equal(log.stdout.trim().split('\n').length, 1); assert.match(log.stdout, /fixture next/);
  assert.match(request('show', '--rev', base, '--path', 'sample.txt').stdout, /\+second/);
  assert.match(request('blame', '--path', 'sample.txt').stdout, /\tworking/);
});

test('write subcommands, raw git flags, option revisions, traversal and malformed typed requests are rejected', () => {
  for (const sub of ['add', 'commit', 'reset', 'checkout', 'config', 'fetch', 'push', 'update-ref']) assert.match(request(sub).error, /GIT_SUBCOMMAND_INVALID/);
  for (const args of [['diff','--output','owned'], ['diff','--rev','-R'], ['status','--rev','HEAD'], ['blame'], ['diff','--path','../outside'], ['diff','--path',repo], ['log','--max-entries','201'], ['log','--max-entries','0'], ['diff','--repo',repo]]) {
    assert.ok(request(...args).error, JSON.stringify(args));
  }
});

test('external diff, textconv, fsmonitor and inherited git injection cannot execute', () => {
  const marker = join(root, 'must-not-exist');
  const poison = `touch ${marker}`;
  git('config', 'diff.external', poison);
  git('config', 'diff.fixture.textconv', poison);
  git('config', 'core.fsmonitor', poison);
  writeFileSync(join(repo, '.gitattributes'), 'sample.txt diff=fixture\n');
  const out = call(['request', 'diff', '--repo', repo, '--path', 'sample.txt'], { GIT_EXTERNAL_DIFF: poison, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'diff.external', GIT_CONFIG_VALUE_0: poison, GIT_DIR: '/does/not/exist' });
  assert.equal(out.code, 0); assert.match(out.stdout, /\+working/);
  assert.throws(() => readFileSync(marker), { code: 'ENOENT' });
  assert.ok(out.argv.includes('--no-ext-diff')); assert.ok(out.argv.includes('--no-textconv'));
});

test('native hardened diff matches, configured clean filters stay inert, and index/refs remain unchanged', () => {
  const marker = join(root, 'filter-must-not-exist');
  git('config', 'filter.fixture.clean', `touch ${marker}`);
  git('config', 'filter.fixture.required', 'true');
  writeFileSync(join(repo, '.gitattributes'), 'sample.txt filter=fixture diff=fixture\n');
  const index = readFileSync(join(repo, '.git/index'));
  const head = git('rev-parse', 'HEAD');
  const remote = git('rev-parse', 'refs/remotes/origin/main');
  const out = request('diff', '--path', 'sample.txt');
  assert.equal(out.code, 0);
  const native = execFileSync('git', [...out.argv], { cwd: repo, env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' }, encoding: 'utf8' });
  assert.equal(out.stdout, native);
  assert.throws(() => readFileSync(marker), { code: 'ENOENT' });
  assert.deepEqual(readFileSync(join(repo, '.git/index')), index);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', 'refs/remotes/origin/main'), remote);
});

test('large real diff is capped and returns incomplete rather than success', () => {
  writeFileSync(join(repo, 'large.txt'), Array.from({ length: 20000 }, (_, i) => `line-${i}-${'x'.repeat(40)}\n`).join(''));
  const out = request('diff', '--path', 'large.txt');
  assert.equal(out.exit, 0); assert.equal(out.code, 2); assert.equal(out.status, 'incomplete'); assert.equal(out.truncated, true);
  assert.ok(Buffer.byteLength(out.stdout) + Buffer.byteLength(out.stderr) <= 65536);
  assert.equal(Buffer.byteLength(out.stdout), 61440);
});
