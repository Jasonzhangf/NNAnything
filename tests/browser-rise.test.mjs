import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('independent status edge gates an already available button', {skip:!process.env.NN_TEST_PLAYWRIGHT},t=>{
  const dir=mkdtempSync(join(tmpdir(),'rise-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const out=join(dir,'samples');
  const result=spawnSync(process.execPath,['playground/sandbox/generate.mjs','browser',out,'--triggers'],
    {encoding:'utf8',timeout:240000});
  assert.ifError(result.error);
  assert.equal(result.status,0,result.stderr+result.stdout);
  const rows=readFileSync(join(out,'dev.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const cases=new Map(rows.map(r=>[r.id.split('/')[2],r]));
  assert.deepEqual([...cases.keys()],['rise','unchanged','initial','fall','elsewhere','missing','replaced','covered','risk','withdrawn','preexisting','no-proof']);
  for(const [key,row] of cases) {
    assert.equal(row.split,'dev');
    assert.equal(row.matchesExpected,true,key);
    const first=row.elements.filter(e=>e.frame_id===row.steps[0].frame_id);
    assert.ok(first.some(e=>e.visible_label==='Continue' && e.enabled && e.exposure_state==='exposed'),key);
    if(key==='initial'||key==='fall') {
      assert.deepEqual(row.steps.map(s=>s.chosen_op),['STOP_UNACHIEVABLE']);
      assert.equal(row.receipts.length,0);
    } else assert.equal(row.steps[0].chosen_op,'WAIT_VISUAL_SETTLE',key);
    assert.equal(row.witness.clicks.length,['rise','no-proof'].includes(key)?1:0,key);
    assert.ok(row.evidence.steps.every(s=>s.labelStatus==='rule_proposed'));
    if(key==='missing'||key==='replaced') assert.equal(row.evidence.observationComplete,false);
    if(key==='rise') {
      const [a,b]=row.witness.observations;
      assert.equal(a.doc_epoch,b.doc_epoch);
      assert.ok(a.frame_rev<b.frame_rev && a.edge.binding && a.edge.binding===b.edge.binding);
      assert.deepEqual([a.edge.value,a.edge.busy,b.edge.value,b.edge.busy],['Pending',true,'Ready',false]);
      const status=f=>row.elements.find(e=>e.frame_id===f.frame_id && e.role==='status' &&
        e.container_elem_key===first.find(item=>item.visible_label==='Continue').container_elem_key);
      assert.equal(status(a).elem_key,status(b).elem_key);
      assert.equal(row.witness.clicks[0].before_frame_id,b.frame_id);
      assert.equal(row.witness.clicks[0].target_elem_key,a.edge.target);
      assert.deepEqual(row.steps.map(s=>s.chosen_op),['WAIT_VISUAL_SETTLE','MOUSE_CLICK_AT','STOP_ACHIEVED']);
      assert.equal(row.evidence.goalLedger[1].status,'satisfied');
    } else if(key==='risk') assert.equal(row.evidence.stopReason,'RISK_CONTROL_DETECTED');
    else assert.equal(row.evidence.status,'Unachievable',key);
  }
});
