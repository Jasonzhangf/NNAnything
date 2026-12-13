import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('IF reads typed properties of A before dispatching to the same card B',
  {skip:!process.env.NN_TEST_PLAYWRIGHT,timeout:300000},t=>{
  const dir=mkdtempSync(join(tmpdir(),'browser-properties-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const out=join(dir,'batch');
  const p=spawnSync(process.execPath,['playground/sandbox/generate.mjs','browser',out,'--properties'],
    {encoding:'utf8',timeout:280000});
  assert.ifError(p.error);
  const failures=join(out,'failures.jsonl');
  assert.equal(p.status,0,p.stderr+p.stdout+(existsSync(failures)?readFileSync(failures,'utf8'):''));
  const rows=readFileSync(join(out,'dev.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const groups={
    GOAL_ACHIEVED:['visible','checked','unchecked','enabled','selected','expanded'],
    EDGE_UNKNOWN:['hidden','elsewhere','mixed','unsupported','duplicate','conflict','covered','self','mixed-conflict'],
    STATUS_NOT_MATCHED:['disabled','aria-disabled'],
    EDGE_EXPIRED:['revoked','replaced'],
    RISK_CONTROL_DETECTED:['risk']
  };
  assert.equal(rows.length,Object.values(groups).flat().length);
  for(const [reason,keys] of Object.entries(groups)) for(const key of keys){
    const row=rows.find(r=>r.id.split('/')[2]===key);
    assert.ok(row?.matchesExpected && row.split==='dev' && row.status==='rule_proposed',key);
    assert.equal(row.evidence.stopReason,reason,key);
    assert.equal(row.witness.clicks.length,reason==='GOAL_ACHIEVED'?1:0,key);
    assert.ok(row.evidence.steps.every(s=>s.labelStatus==='rule_proposed'));
    const {facts,target}=row.witness.observations[0].edge;
    const props=facts.filter(f=>f.property);
    assert.ok(props.length && props.every(f=>f.name===(key==='self'?'Continue':'Option') && f.key!==target));
    if(key==='enabled'){
      assert.deepEqual(props.map(f=>f.property),['enabled','checked']);
      assert.equal(props[0].key,props[1].key);
    }
    if(reason==='EDGE_UNKNOWN'){
      assert.equal(props[0].state,['duplicate','conflict','mixed-conflict','self'].includes(key)?'conflict':'unknown');
      assert.ok(!Object.hasOwn(props[0],'value'));
    }
    if(reason==='EDGE_EXPIRED') assert.equal(row.receipts[0].actuation_status,'refused_stale');
    if(['unchecked','expanded','disabled','aria-disabled'].includes(key)) assert.equal(props[0].value,false);
  }
});
