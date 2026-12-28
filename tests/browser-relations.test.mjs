import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function workspace(t) {
  const dir=mkdtempSync(join(tmpdir(),'browser-relations-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

function relations(){
  const p=spawnSync('dist/bin/nn-browser',['table','relations'],{encoding:'utf8'});
  assert.equal(p.status,0,p.stdout+p.stderr);
  return JSON.parse(p.stdout);
}

test('the caller selects a relation, never an internal operation or competing scope',t=>{
  const db=join(workspace(t),'unused.db');
  const form=relations();
  assert.deepEqual(form.fields,{kind:'enum',anchor:'string'});
  assert.equal(form.rows.filter(r=>r.kind==='sameOwner').length,1);
  const relation={kind:'sameOwner',anchor:'Beta'};
  const base={mode:'IF',expr:{element:'Option',property:'checked',equals:true},relation};
  for(const [statusCondition,containerFilter] of [
    [base,{mustInclude:['Alpha']}],[{mode:'IF',to:'Ready',relation}],
    [{mode:'WHEN',from:'Wait',to:'Ready',relation}],
    ...[null,{}, {...relation,kind:'missing'}, {...relation,anchor:' '},
      {...relation,operation:'BIND_UNIQUE_OWNER'}].map(r=>[{...base,relation:r}])
  ]){
    const goal={url:'http://127.0.0.1/unused',profileId:'iso-test',statusCondition,containerFilter,
      conditions:[{kind:'click_target',expectedValue:'Continue'},{kind:'reach_text',expectedValue:'Done'}]};
    const p=spawnSync('dist/bin/nn-browser',['run','--db-path',db,'--goal',JSON.stringify(goal)],{encoding:'utf8'});
    assert.equal(JSON.parse(p.stdout||p.stderr).errorCode,'INVALID_GOAL_SPEC');
    assert.equal(existsSync(db),false);
  }
});

test('the engine rejects an echoed Beta request bound to the Alpha card before ACTUATE',t=>{
  const dir=workspace(t),driver=join(dir,'misbound.mjs'),model=join(dir,'model.nnbin');
  copyFileSync('dist/models/nn-browser-policy.nnbin',model);
  const dispatched=join(dir,'dispatched');
  writeFileSync(driver,`
    import {createInterface} from 'node:readline';
    import {writeFileSync} from 'node:fs';
    const item=(elemKey,containerElemKey,tag,ariaLabel)=>({elemKey,containerElemKey,tag,ariaLabel,
      visibleLabel:ariaLabel,clippedW:60,clippedH:20,exposureState:'exposed',enabled:true,
      surfaceKind:tag==='button'?'control':'content',goalMatchScore:tag==='button'?1:0});
    let relation;
    for await(const line of createInterface({input:process.stdin})){
      const m=JSON.parse(line);
      if(m.cmd==='OPEN') relation=m.statusTo.relation;
      if(m.cmd==='ACTUATE') writeFileSync(${JSON.stringify(dispatched)},'unexpected');
      const frame={frameRev:1,vw:960,vh:640,elements:[item('a','one','h2','Alpha'),item('b','two','h2','Beta'),
        item('button','one','button','Continue'),item('check','one','input','Option')],
        edge:{binding:'wrong',busy:false,available:true,target:'button',
          relation:{...relation,anchorKey:'a',ownerKey:'one'},
          facts:[{name:'Option',property:'checked',state:'known',key:'check',value:true}]}};
      console.log(JSON.stringify({ok:true,frame}));
      if(m.cmd==='CLOSE') break;
    }`);
  const goal={profileId:'iso-test',url:'http://127.0.0.1/unused',maxSteps:2,
    conditions:[{kind:'click_target',expectedValue:'Continue'},{kind:'reach_text',expectedValue:'Done'}],
    statusCondition:{mode:'IF',relation:{kind:'sameOwner',anchor:'Beta'},
      expr:{element:'Option',property:'checked',equals:true}}};
  const p=spawnSync('dist/bin/nn-browser',['run','--db-path',join(dir,'test.db'),'--model-path',model,
    '--driver-path',driver,'--goal',JSON.stringify(goal)],{encoding:'utf8',timeout:15000,
      env:{...process.env,NN_BROWSER_BACKEND:'http-viewport'}});
  assert.equal(existsSync(dispatched),false);
  assert.equal(p.status,3,p.stderr+p.stdout);
  assert.equal(JSON.parse(p.stdout).stopReason,'EDGE_UNKNOWN');
});

test('sameOwner resolves only one foreground owner and rechecks the anchor before pressing',
  {skip:!process.env.NN_TEST_PLAYWRIGHT,timeout:260000},t=>{
  const out=join(workspace(t),'batch');
  const p=spawnSync(process.execPath,['playground/sandbox/generate.mjs','browser',out,'--relations'],
    {encoding:'utf8',timeout:240000});
  assert.ifError(p.error);
  const failures=join(out,'failures.jsonl');
  assert.equal(p.status,0,p.stderr+p.stdout+(existsSync(failures)?readFileSync(failures,'utf8'):''));
  const rows=readFileSync(join(out,'dev.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const groups={
    GOAL_ACHIEVED:['first','second','reordered'],
    EDGE_UNKNOWN:['missing','hidden','ambiguous','two-buttons','no-button','other-card','legacy'],
    STATUS_NOT_MATCHED:['unchecked'],
    EDGE_EXPIRED:['changed-owner','new-anchor'],
    RISK_CONTROL_DETECTED:['risk']
  };
  const operation=relations().rows.find(r=>r.kind==='sameOwner').operation;
  assert.equal(rows.length,Object.values(groups).flat().length);
  for(const [reason,keys] of Object.entries(groups)) for(const key of keys){
    const row=rows.find(r=>r.id.split('/')[2]===key);
    assert.ok(row?.matchesExpected && row.split==='dev' && row.status==='rule_proposed',key);
    assert.equal(row.evidence.stopReason,reason,key);
    assert.equal(row.witness.clicks.length,reason==='GOAL_ACHIEVED'?1:0,key);
    const relation=row.input.statusCondition.relation;
    assert.deepEqual(row.witness.observations[0].relationRequest,relation?{...relation,operation}:undefined);
    if(reason==='EDGE_EXPIRED') assert.equal(row.receipts[0].actuation_status,'refused_stale');
    if(reason!=='GOAL_ACHIEVED') continue;
    const {edge,frame_id}=row.witness.observations[0];
    const first=row.elements.filter(e=>e.frame_id===frame_id);
    const buttons=first.filter(e=>e.tag==='button');
    assert.equal(buttons.length,2);
    const owner=first.find(e=>e.tag==='h2' && e.visible_label===(key==='first'?'Alpha':'Beta'));
    assert.equal(edge.relation.anchorKey,owner.elem_key);
    assert.equal(edge.relation.operation,operation);
    assert.equal(edge.relation.ownerKey,owner.container_elem_key);
    assert.equal(first.find(e=>e.elem_key===edge.facts[0].key).container_elem_key,owner.container_elem_key);
    assert.equal(row.witness.clicks[0].target_elem_key,buttons[key==='second'?1:0].elem_key);
  }
});
