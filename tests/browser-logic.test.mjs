import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('same-card IF expressions use painted facts and recheck every binding before mouse down',
  {skip:!process.env.NN_TEST_PLAYWRIGHT,timeout:300000},t=>{
  const dir=mkdtempSync(join(tmpdir(),'browser-logic-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const out=join(dir,'batch');
  const p=spawnSync(process.execPath,['playground/sandbox/generate.mjs','browser',out,'--logic'],
    {encoding:'utf8',timeout:280000});
  assert.ifError(p.error);
  assert.equal(p.status,0,p.stderr+p.stdout);
  const rows=readFileSync(join(out,'dev.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const expected={
    'or-conflict':'EDGE_UNKNOWN','exact-name':'STATUS_NOT_MATCHED',
    both:'GOAL_ACHIEVED','false-unknown':'STATUS_NOT_MATCHED','true-unknown':'EDGE_UNKNOWN',
    either:'GOAL_ACHIEVED',neither:'STATUS_NOT_MATCHED',unresolved:'EDGE_UNKNOWN',
    inverse:'GOAL_ACHIEVED',missing:'EDGE_UNKNOWN',conflict:'EDGE_UNKNOWN',hidden:'EDGE_UNKNOWN',
    repeat:'GOAL_ACHIEVED',risk:'RISK_CONTROL_DETECTED',withdrawn:'EDGE_EXPIRED',
    replaced:'EDGE_EXPIRED','no-proof':'EDGE_POSTCONDITION_MISSING'
  };
  const byKey=new Map(rows.map(r=>[r.id.split('/')[2],r]));
  assert.equal(rows.length,Object.keys(expected).length);
  for(const [key,reason] of Object.entries(expected)){
    const row=byKey.get(key);
    assert.equal(row.evidence.stopReason,reason,key);
    assert.ok(row.matchesExpected && row.split==='dev' && row.status==='rule_proposed',key);
    assert.ok(row.evidence.steps.every(s=>s.labelStatus==='rule_proposed'));
    assert.equal(row.witness.clicks.length,['GOAL_ACHIEVED','EDGE_POSTCONDITION_MISSING'].includes(reason)?1:0,key);
    if(reason==='EDGE_EXPIRED') assert.equal(row.receipts[0].actuation_status,'refused_stale');
    const facts=row.witness.observations[0].edge.facts;
    const lock=['conflict','or-conflict'].includes(key)?'conflict':
      ['false-unknown','true-unknown','either','unresolved','missing','hidden'].includes(key)?'unknown':'Open';
    const expectedFacts=key==='exact-name'?{' lock ':'Locked'}:
      ['inverse','missing','conflict'].includes(key)?{lock}:{load:'Ready',lock};
    assert.equal(facts.length,Object.keys(expectedFacts).length,key);
    assert.deepEqual(Object.fromEntries(facts.map(f=>[f.name,f.state==='known'?f.value:f.state])),expectedFacts,key);
  }
});
