import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, after } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'h1-'));
after(() => rmSync(dir, { recursive: true, force: true }));
function run(args, rc = 0, repo = root) {
  const result = spawnSync(process.env.NN_CODE_TEST_BIN ?? join(root, 'dist/bin/nn-code'),
    [...args, '--repo', repo, '--db-path', join(dir, 'query.sqlite')],
    {env: {...process.env, NN_CODE_NO_AUTO_DAEMON: '1'}});
  assert.ifError(result.error);
  assert.equal(result.status, rc, String(result.stderr) + String(result.stdout).slice(0, 300));
  return {bytes: result.stdout.length, ...JSON.parse(result.stdout)};
}
const calls = ['calls','--scope','lib','--language','ts','--symbol','readBit','--max-depth','2'];
const file = 'lib/core/conditions.ts';
const symbols = ['symbols','--scope',file,'--symbol','readBit','--declarations-only'];
test('compact retains every edge without trace fields', () => {
  const base = run(calls);
  const small = run([...calls, '--compact']);
  console.log('calls stdout bytes', base.bytes, small.bytes, 'edges', small.verifiedMatches.length);
  assert.ok(base.decisionPath && base.unrelatedGaps);
  assert.equal(small.verifiedMatches.length, 37);
  assert.ok(small.bytes <= 3500);
  assert.equal(small.compact, true);
  for (const key of ['decisionPath','unrelatedGaps','dbPath','model','gateRefusals']) assert.ok(!(key in small));
  assert.deepEqual(small.verifiedMatches.map(({f,l,c,k,fn}) => [small.files[f],l,c,small.kinds[k],small.callers[fn]]),
    base.verifiedMatches.map(m => [m.file,m.line,m.col,m.kind,m.caller ?? undefined]));
  assert.ok(small.verifiedMatches.every(m => !('fileBlake3' in m || 'receiptId' in m)));
});
for (const flags of [['--full','--compact'], ...['41','-1','abc','1.5'].map(v => ['--context-lines',v])]) {
  test(flags.join(' '), () => assert.equal(run([...symbols,...flags],4).reasonCode,'ARGUMENTS_INVALID'));
}
test('source bytes, surrounding lines and compact budget', () => {
  const lines = readFileSync(join(root,file),'utf8').split('\n');
  const out = run([...symbols,'--include-body','--compact']);
  console.log('symbols stdout bytes',out.bytes);
  const [m] = out.verifiedMatches;
  assert.equal(m.bodyStatus,'ok');
  assert.deepEqual([m.bodyStartLine,m.bodyEndLine,m.bodyTruncated],[42,44,false]);
  assert.equal(m.body,lines.slice(41,44).join('\n')+'\n');
  assert.ok(out.bytes <= 1500);
  const [ctx] = run([...symbols,'--context-lines','3']).verifiedMatches;
  assert.deepEqual([ctx.contextStartLine,ctx.contextEndLine],[39,47]);
  assert.deepEqual(ctx.contextLines,lines.slice(38,47));
});
test('body and context limits', () => {
  writeFileSync(join(dir,'long.ts'), 'export function longFn() {\n'+'  // padding\n'.repeat(125)+'}\n'+'longFn();\n'.repeat(8));
  const out = run(['symbols','--scope','long.ts','--symbol','longFn','--include-body','--context-lines','40'],0,dir);
  const m = out.verifiedMatches.find(x => x.kind === 'declaration');
  assert.equal(m.bodyStatus,'truncated');
  assert.equal(m.bodyTruncated,true);
  assert.equal(m.bodyEndLine,120);
  assert.equal(out.contextTruncated,true);
  assert.equal(out.verifiedMatches.reduce((n,x) => n+(x.contextLines?.length ?? 0),0),400);
});
for (const flags of [[], ['--regex']]) test(`search returns source context (${flags[0] ?? 'literal'})`, () => {
  const lines = readFileSync(join(root,file),'utf8').split('\n');
  const result = run(['search','--scope',file,'--pattern','readBit',...flags,'--context-lines','3','--compact']);
  const [hit] = result.matches;
  const line = hit.l ?? hit.line;
  assert.notEqual(hit.contextStatus,'digest_unavailable');
  assert.deepEqual(hit.contextLines,lines.slice(line - 4,line + 3));
});
