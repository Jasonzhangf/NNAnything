import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'nn-context-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return { write: (file,text) => writeFileSync(join(dir,file),text), run: (command,language='rust') => {
    const res = spawnSync(process.env.NN_CODE_TEST_BIN ?? 'dist/bin/nn-code', [command,'--repo',dir,'--scope','.',
      '--language',language,'--symbol','seed','--max-depth','1','--model',resolve('dist/models/nn-code-policy.nnbin'),
      '--db-path',join(dir,'test.db'),'--full'], {encoding:'utf8',env:{...process.env,NN_CODE_NO_AUTO_DAEMON:'1'}});
    assert.ifError(res.error);
    return {rc:res.status,...JSON.parse(res.stdout)};
  }};
}

test('Rust call syntax in opaque tokens returns context, never proof', t => {
  const {write,run} = fixture(t);
  write('a.rs','fn run() { seed(); opaque!(seed()); }\n');
  for (const command of ['calls','symbols']) {
    const out = run(command);
    assert.equal(out.rc,0);
    assert.equal(out.status,'incomplete');
    assert.equal(out.coverageComplete,false);
    assert.deepEqual(out.verifiedMatches.map(m=>m.col),[12]);
    assert.deepEqual(out.macroContexts.map(m=>[m.file,m.line,m.col,m.snippet]),[['a.rs',1,28,'fn run() { seed(); opaque!(seed()); }']]);
  }
  assert.equal(run('discover-verify').rc,2);
  write('b.rs','opaque!{seed}\n');
  assert.equal(run('calls').rc,2);
});

test('same-hop calls across files share a decision and preserve site provenance', t => {
  const {write,run} = fixture(t);
  for (let i=0;i<12;i++) write(`${i}.ts`,`function f${i}(){seed();}\n`);
  const out=run('calls','ts');
  assert.equal(out.rc,0);
  assert.equal(out.verifiedCount,12);
  assert.equal(out.stepsExecuted,2);
  for (const m of out.verifiedMatches) {
    const receipt=out.receipts.find(r=>r.receiptId===m.receiptId);
    assert.ok(receipt.payload.sites.some(s=>s.file===m.file && s.fileBlake3===m.fileBlake3));
  }
});
