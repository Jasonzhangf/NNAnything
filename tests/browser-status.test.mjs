import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function workspace(t) {
  const dir=mkdtempSync(join(tmpdir(),'status-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  return dir;
}

test('invalid or conflicting status conditions fail before opening any database',t=>{
  const db=join(workspace(t),'unused.db');
  const base={url:'file:///unused',profileId:'isolated-status',
    conditions:[{kind:'click_target',expectedValue:'Continue'},{kind:'reach_text',expectedValue:'Finished'}]};
  for(const statusCondition of [{mode:'IF',to:''},{mode:'WHEN',to:'Ready'},
    ...[null,{status:'',equals:'Ready'},{op:'OR',args:[]},{op:'NOT',args:[]},
      {element:'Option',property:'checked',equals:'false'},
      {element:'Option',property:'checked',equals:true,operation:'READ_FOCUS'},
      {element:'Option',property:'pressed',equals:true,attribute:'aria-expanded'},
      {element:' ',property:'enabled',equals:true},{element:'Option',property:'invented',equals:true},
      {element:'Option',property:'checked',equals:true,extra:1},
      {op:'AND',args:[{status:'load',equals:'Ready'}]},{op:'XOR',args:[]},
      {status:'load',equals:'Ready',extra:true}].map(expr=>({mode:'IF',expr})),
    {mode:'IF',to:'Ready',expr:{status:'load',equals:'Ready'}},
    {mode:'IF',from:'Pending',to:'Ready'},{mode:'WHILE',to:'Ready'},null,
    {mode:'IF',to:'Ready',unexpected:true},{mode:'WHEN',from:'Ready',to:'Ready'},
    {mode:'UNTIL',to:'Ready'},{mode:'UNTIL',to:'Ready',maxWaits:0},
    {mode:'UNTIL',to:'Ready',maxWaits:1.5},{mode:'UNTIL',to:'Ready',maxWaits:3},
    {mode:'WHEN',event:'removed',from:'Busy',to:'Ready'},
    {mode:'WHEN',event:'removed'}, {mode:'IF',to:'Ready',maxWaits:1},
    {mode:'IF',to:'Ready'}]) {
    const goal={...base,statusCondition};
    if(statusCondition?.mode==='IF' && Object.keys(statusCondition).length===2 && statusCondition.to)
      goal.whenAppears={from:'Pending',to:'Ready'};
    const p=spawnSync('dist/bin/nn-browser',['run','--db-path',db,'--goal',JSON.stringify(goal),
      '--model-path',join(db,'not-a-model')],{encoding:'utf8'});
    assert.equal(p.status,1);
    assert.equal(JSON.parse(p.stdout||p.stderr).errorCode,'INVALID_GOAL_SPEC');
    assert.ok(!existsSync(db));
  }
});

test('an older engine cannot silently dispatch a statusCondition through the updated driver',()=>{
  const open={cmd:'OPEN',profileId:'isolated-compat',url:'file:///unused',
    goal:{statusCondition:{mode:'IF',to:'Ready'}}};
  const p=spawnSync(process.execPath,['application/browser-runner/driver.mjs'],
    {input:JSON.stringify(open)+'\n',encoding:'utf8'});
  assert.equal(p.status,0,p.stderr);
  assert.deepEqual(JSON.parse(p.stdout),{ok:false,errorCode:'SESSION_OPEN_ERROR',
    message:'STATUS_CONDITION_ENGINE_REQUIRED'});
});

test('IF and WHEN see identical pages and differ only by the required status history',
  {skip:!process.env.NN_TEST_PLAYWRIGHT},t=>{
  const out=join(workspace(t),'batch');
  const p=spawnSync(process.execPath,['playground/sandbox/generate.mjs','browser',out,'--status'],
    {encoding:'utf8',timeout:240000});
  assert.ifError(p.error);
  assert.equal(p.status,0,p.stderr+p.stdout);
  const rows=readFileSync(join(out,'dev.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const byKey=new Map(rows.map(r=>[r.id.split('/')[2],r]));
  const expected={
    'ready-if':'GOAL_ACHIEVED','ready-when':'EDGE_NOT_OBSERVED',
    'loading-if':'STATUS_NOT_MATCHED','loading-when':'GOAL_ACHIEVED',
    'different':'STATUS_NOT_MATCHED','busy':'EDGE_UNKNOWN','hidden':'EDGE_UNKNOWN',
    'ambiguous':'EDGE_UNKNOWN','disabled':'EDGE_TARGET_UNAVAILABLE',
    'risk':'RISK_CONTROL_DETECTED','withdrawn':'EDGE_EXPIRED',
    'preexisting':'EDGE_PROOF_PREEXISTING','no-proof':'EDGE_POSTCONDITION_MISSING'
  };
  assert.equal(rows.length,Object.keys(expected).length);
  for(const [key,reason] of Object.entries(expected)){
    const row=byKey.get(key);
    assert.equal(row.evidence.stopReason,reason,key);
    assert.ok(row.matchesExpected && row.split==='dev' && row.source==='status-change');
    assert.ok(row.evidence.steps.every(s=>s.labelStatus==='rule_proposed'));
    if(row.input.statusCondition.mode==='IF') assert.ok(!row.steps.some(s=>s.chosen_op==='WAIT_VISUAL_SETTLE'));
    if(key==='hidden') {
      assert.equal(row.evidence.observationComplete,false);
      assert.deepEqual(row.elements.filter(e=>e.visible_label==='Continue').map(e=>e.tag),['article','button']);
    }
    assert.equal(row.witness.clicks.length,['ready-if','loading-when','no-proof'].includes(key)?1:0,key);
    if(key==='withdrawn') assert.equal(row.receipts[0].actuation_status,'refused_stale');
  }
  for(const key of ['ready','loading']){
    const a=byKey.get(key+'-if'),b=byKey.get(key+'-when');
    assert.equal(a.input.body,b.input.body);
    assert.deepEqual(a.input.conditions,b.input.conditions);
    assert.equal(a.witness.observations[0].edge.value,b.witness.observations[0].edge.value);
  }
  assert.deepEqual(byKey.get('ready-if').steps.map(s=>s.chosen_op),['MOUSE_CLICK_AT','STOP_ACHIEVED']);
  assert.deepEqual(byKey.get('loading-when').steps.map(s=>s.chosen_op),['WAIT_VISUAL_SETTLE','MOUSE_CLICK_AT','STOP_ACHIEVED']);
});
