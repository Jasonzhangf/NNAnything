import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('removal and bounded waits require observed evidence before a single dispatch',
  {skip:!process.env.NN_TEST_PLAYWRIGHT},t=>{
  const dir=mkdtempSync(join(tmpdir(),'wait-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const out=join(dir,'samples');
  const result=spawnSync(process.execPath,['playground/sandbox/generate.mjs','browser',out,'--wait'],
    {encoding:'utf8',timeout:300000});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr+result.stdout);
  const rows=readFileSync(join(out,'dev.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const cases=new Map(rows.map(r=>[r.id.split('/')[2],r]));
  const expected={
    removed:['GOAL_ACHIEVED',1,1],hidden:['EDGE_UNKNOWN',1],offscreen:['EDGE_UNKNOWN',1],
    occluded:['EDGE_UNKNOWN',1],replaced:['EDGE_UNKNOWN',1],reappeared:['EDGE_EXPIRED',1],
    'hidden-replacement':['EDGE_UNKNOWN',1],
    absent:['EDGE_UNKNOWN',0],unchanged:['EDGE_NOT_OBSERVED',1],
    immediate:['GOAL_ACHIEVED',0,1],later:['GOAL_ACHIEVED',2,1],
    short:['WAIT_LIMIT_REACHED',1],timeout:['WAIT_LIMIT_REACHED',2],
    idle:['WAIT_SOURCE_MISSING',0],risk:['RISK_CONTROL_DETECTED',1],
    rebound:['EDGE_UNKNOWN',1],unproven:['EDGE_POSTCONDITION_MISSING',0,1]
  };
  assert.equal(rows.length,Object.keys(expected).length);
  for(const [key,[reason,waits,clicks=0]] of Object.entries(expected)){
    const row=cases.get(key);
    assert.equal(row.evidence.stopReason,reason,key);
    assert.equal(row.steps.filter(s=>s.chosen_op==='WAIT_VISUAL_SETTLE').length,waits,key);
    assert.equal(row.witness.clicks.length,clicks,key);
    assert.equal(row.steps.filter(s=>s.chosen_op==='MOUSE_CLICK_AT').length,key==='reappeared'?1:clicks,key);
    assert.ok(row.matchesExpected && row.split==='dev' && row.evidence.steps.every(s=>s.labelStatus==='rule_proposed'));
    if(['EDGE_UNKNOWN','WAIT_LIMIT_REACHED','WAIT_SOURCE_MISSING'].includes(reason)) assert.equal(row.evidence.observationComplete,false);
  }
  const [first,next]=cases.get('removed').witness.observations;
  assert.ok(first.edge.binding && first.edge.binding===next.edge.binding);
  assert.equal(first.edge.value,'Pending');
  assert.equal(next.edge.removed,true);
  assert.equal(cases.get('removed').witness.clicks[0].before_frame_id,next.frame_id);
  assert.equal(cases.get('reappeared').receipts.at(-1).actuation_status,'refused_stale');
  assert.equal(cases.get('later').input.body,cases.get('short').input.body);
  assert.deepEqual(cases.get('later').witness.observations.slice(0,3).map(o=>o.edge.value),['Pending','Working','Ready']);
  assert.equal(cases.get('risk').steps.at(-1).chosen_op,'PAUSE_NEEDS_HUMAN');
});
