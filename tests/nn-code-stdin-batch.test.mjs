import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';

const bin = resolve(process.env.NN_CODE_TEST_BIN ?? 'dist/bin/nn-code');
const mixed = [
  {id:'f',cmd:'files',args:{ext:'ts'}},
  {id:'q',cmd:'search',args:{scope:'a.ts',pattern:'seed'}},
  {id:'r',cmd:'slice',args:{range:['a.ts:1-2'],max_total_lines:2}},
  {id:'s',cmd:'symbols',args:{scope:'a.ts',list:true}},
];
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'nn-code-stdin-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'a.ts'),'export function seed() {}\nseed();\n');
  const db = join(root,'state.sqlite3');
  const invoke = (requests, flags=[], status=0, env={})=>{
    const input = typeof requests==='string' ? requests : JSON.stringify(requests);
    const r = spawnSync(bin,['batch','--repo',root,'--db-path',db,...flags],{input,encoding:'utf8',timeout:25000,env:{...process.env,...env}});
    assert.ifError(r.error);
    assert.equal(r.status,status,r.stderr+r.stdout);
    return JSON.parse(r.stdout);
  };
  return {root,db,invoke};
}
test('ordered mixed stdin batch persists child receipts in one WAL store', t=>{
  const {invoke,db}=fixture(t);
  const out=invoke(mixed,['--stdin']);
  assert.equal(out.schema,'nnanything.nn-code.batch.v1');
  assert.deepEqual([out.count,out.okCount,out.failedCount],[4,4,0]);
  assert.deepEqual(out.results.map(r=>r.id),['f','q','r','s']);
  assert.ok(out.durationMs>=0);
  assert.equal(out.telemetry.status,'persisted');
  const rows=out.results.map(r=>r.result);
  assert.ok(rows[0].files.some(f=>(f.path??f)==='a.ts'));
  assert.equal(rows[1].matchCount,2);
  assert.equal(rows[2].slices[0].text,'export function seed() {}\nseed();\n');
  assert.equal(rows[3].symbols[0].name,'seed');
  const state=spawnSync('sqlite3',[db,'PRAGMA journal_mode; SELECT run_id FROM episodes ORDER BY rowid;'],{encoding:'utf8'});
  assert.ifError(state.error);
  assert.equal(state.status,0,state.stderr);
  assert.deepEqual(state.stdout.trim().split('\n'),['wal',...rows.map(r=>r.runId)]);
});
test('batch reports write_failed for an unwritable store and scopes caller per request',t=>{
  const {invoke,db}=fixture(t);
  const rows=invoke([
    {id:'c1',cmd:'slice',args:{range:'a.ts:1-2',caller:'fixture-a'}},
    {id:'c2',cmd:'slice',args:{range:'a.ts:1-2'}},
    {id:'c3',cmd:'slice',args:{range:'a.ts:1-2',caller:'fixture-c'}},
  ],['--stdin']);
  assert.deepEqual(rows.results.map(r=>r.result.telemetry.callerApp),['fixture-a','unknown','fixture-c']);
  const broken=spawnSync(bin,['batch','--stdin','--repo','.', '--db-path',join(db,'nested','x.db')],{input:JSON.stringify([{id:'f',cmd:'files',args:{ext:'ts'}}]),encoding:'utf8',timeout:25000,env:{...process.env,NN_CODE_TEST_BIN:bin}});
  assert.ifError(broken.error);
  assert.equal(broken.status,0,broken.stderr);
  const failed=JSON.parse(broken.stdout);
  assert.equal(failed.telemetry.status,'write_failed');
  assert.equal(failed.results[0].result.telemetry.status,'write_failed');
});
test('stdin is mandatory and input ceilings precede dispatch',t=>{
  const {invoke}=fixture(t);
  assert.equal(invoke([],[],4).reasonCode,'ARGUMENTS_INVALID');
  assert.equal(invoke('[' ,['--stdin'],4).reasonCode,'INVALID_BATCH_JSON');
  assert.equal(invoke(' '.repeat(262145),['--stdin'],4).reasonCode,'BATCH_INPUT_TOO_LARGE');
  assert.equal(invoke(Array(33).fill(mixed[0]),['--stdin'],4).reasonCode,'BATCH_REQUEST_LIMIT');
  for(const n of [0,1,33]) assert.equal(invoke(mixed,['--stdin','--max-requests',String(n)],4).reasonCode,'BATCH_REQUEST_LIMIT');
});
