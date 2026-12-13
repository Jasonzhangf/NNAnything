import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function workspace(t) {
  const dir=mkdtempSync(join(tmpdir(),'browser-recovery-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('invalid recovery requests are rejected before opening a database',t=>{
  const db=join(workspace(t),'unused.db');
  for(const riskRecovery of [null,{}, {anchor:' ',timeoutMs:1000},{anchor:'Home',timeoutMs:120001},
      {anchor:'Home',timeoutMs:0},{anchor:'Home',timeoutMs:1000.5},{anchor:'Home',timeoutMs:1000,retry:true}]){
    const goal={url:'file:///unused',profileId:'iso-risk',
      conditions:[{kind:'reach_text',expectedValue:'Done'}],riskRecovery};
    const p=spawnSync('dist/bin/nn-browser',['run','--db-path',db,'--goal',JSON.stringify(goal)],{encoding:'utf8'});
    assert.equal(JSON.parse(p.stdout||p.stderr).errorCode,'INVALID_GOAL_SPEC');
    assert.ok(!existsSync(db));
  }
});

test('risk release requires a newly visible stable business anchor and never replays the action',
  {skip:!process.env.NN_TEST_PLAYWRIGHT,timeout:240000},t=>{
  const out=join(workspace(t),'batch');
  const p=spawnSync(process.execPath,['playground/sandbox/generate.mjs','browser',out,'--recovery'],
    {encoding:'utf8',timeout:220000});
  assert.ifError(p.error);
  assert.equal(p.status,0,p.stderr+p.stdout);
  const rows=readFileSync(join(out,'dev.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const expected={
    CLEARED:['checking','automatic','later'],
    DETECTED:['persistent','returned'],
    UNCONFIRMED:['multi-split','visibility-change','split','unstable','duplicate','success-only','blank','hidden','preexisting','busy']
  };
  assert.equal(rows.length,Object.values(expected).flat().length);
  for(const [outcome,keys] of Object.entries(expected)) for(const key of keys){
    const row=rows.find(r=>r.id.split('/')[2]===key);
    assert.ok(row?.matchesExpected,key);
    assert.equal(row.evidence.stopReason,'RISK_CONTROL_'+outcome,key);
    assert.equal(row.evidence.status,'PausedHuman');
    assert.deepEqual(row.steps.map(s=>s.chosen_op),['PAUSE_NEEDS_HUMAN']);
    assert.equal(row.evidence.steps[0].labelStatus,'rule_proposed');
    assert.deepEqual(row.receipts,[]);
    assert.equal(row.split,'dev');
    const frames=row.evidence.frames;
    assert.deepEqual(frames.map(f=>f.recoveryWitness.count),row.witness.frames.map(f=>f.witness.count));
    if(outcome==='CLEARED'){
      const [a,b]=frames.slice(-2).map(f=>f.recoveryWitness);
      assert.ok(a.sameSite && b.sameSite && a.foreground && b.foreground);
      assert.equal(a.documentId,b.documentId);
      assert.equal(a.revision,b.revision);
      assert.ok(b.observedMs-a.observedMs>=300);
      for(const f of frames.slice(-2)) {
        for(const key of ['hasAuthBarrier','hasPaymentBarrier','hasBlockingModal','visualLoading'])
          assert.equal(f[key],false,key);
        assert.equal(f.inflightMutations,0);
      }
    }
    assert.equal(frames[0].hasCaptchaBarrier,true);
    assert.equal(frames.at(-1).hasCaptchaBarrier,outcome==='DETECTED');
    if(key==='returned') assert.ok(frames.some(f=>!f.hasCaptchaBarrier));
    if(key==='later') assert.equal(frames[2].hasCaptchaBarrier,true);
    if(key==='duplicate') assert.equal(row.witness.frames.at(-1).witness.count,2);
    if(key==='preexisting') assert.equal(row.witness.frames[0].witness.count,1);
    if(key==='multi-split') assert.equal(frames[0].recoveryWitness.count,2);
  }
});
