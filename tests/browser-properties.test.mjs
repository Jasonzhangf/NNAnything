import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {launchFixture} from '../playground/sandbox/offline.mjs';

function propertyForm(){
  const p=spawnSync('dist/bin/nn-browser',['table','properties'],{encoding:'utf8'});
  assert.equal(p.status,0,p.stdout+p.stderr);
  return JSON.parse(p.stdout);
}

test('property form enumerates unique operations and restricts caller fields',()=>{
  const {fields,rows}=propertyForm();
  assert.deepEqual(fields,{element:'string',property:'enum',equals:'boolean'});
  assert.equal(new Set(rows.map(r=>r.property)).size,rows.length);
  const byName=Object.fromEntries(rows.map(r=>[r.property,r]));
  assert.equal(byName.pressed.operation,byName.expanded.operation);
  assert.equal(byName.pressed.attribute,'aria-pressed');
  assert.equal(byName.focused.operation,'READ_FOCUS');
});

test('an unavailable observation operation fails explicitly in the real driver',
  {skip:!process.env.NN_TEST_PLAYWRIGHT},async t=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'property-message-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const server=await launchFixture();
  try {
    const file=join(cwd,'scene.html'),url=pathToFileURL(file).href;
    writeFileSync(file,'<article><button aria-label="Option">Pin</button><button>Continue</button></article>');
    const goal={conditions:[{kind:'click_target',expectedValue:'Continue'},{kind:'reach_text',expectedValue:'Finished'}]};
    const statusTo={names:[{name:'Option',property:'pressed',operation:'MISSING',selector:'button'}]};
    const messages=[{cmd:'OPEN',profileId:'iso-missing',url,goal,statusTo},{cmd:'OBSERVE'},{cmd:'CLOSE'}];
    const output=await new Promise((done,reject)=>{
      const child=execFile(process.execPath,[resolve('playground/sandbox/driver.mjs')],{cwd,timeout:25000,
        env:{PATH:process.env.PATH,HOME:cwd,NN_TEST_PLAYWRIGHT:process.env.NN_TEST_PLAYWRIGHT,
          NN_FIXTURE_URL:url,NN_FIXTURE_ENDPOINT:server.wsEndpoint()}},(err,out)=>err?reject(err):done(out));
      child.stdin.end(messages.map(m=>JSON.stringify(m)).join('\n')+'\n');
    });
    const [opened,observed,closed]=output.trim().split('\n').map(JSON.parse);
    assert.ok(opened.ok && closed.ok && !observed.ok);
    assert.equal(observed.errorCode,'OBSERVATION_INCOMPLETE');
    assert.match(observed.message,/UNKNOWN_PROPERTY_OPERATION/);
  } finally { await server.close(); }
});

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
    GOAL_ACHIEVED:['visible','checked','unchecked','enabled','selected','expanded','pressed','focused'],
    EDGE_UNKNOWN:['hidden','elsewhere','mixed','unsupported','duplicate','conflict','covered','self','mixed-conflict','pressed-mixed','wrong-control'],
    STATUS_NOT_MATCHED:['disabled','aria-disabled'],
    EDGE_EXPIRED:['revoked','replaced','blurred'],
    RISK_CONTROL_DETECTED:['risk']
  };
  assert.equal(rows.length,Object.values(groups).flat().length);
  const form=propertyForm();
  const observed=new Set();
  for(const [reason,keys] of Object.entries(groups)) for(const key of keys){
    const row=rows.find(r=>r.id.split('/')[2]===key);
    assert.ok(row?.matchesExpected && row.split==='dev' && row.status==='rule_proposed',key);
    assert.equal(row.evidence.stopReason,reason,key);
    assert.equal(row.witness.clicks.length,reason==='GOAL_ACHIEVED'?1:0,key);
    assert.ok(row.evidence.steps.every(s=>s.labelStatus==='rule_proposed'));
    const {facts,target}=row.witness.observations[0].edge;
    const props=facts.filter(f=>f.property);
    const requests=row.witness.observations[0].requests;
    for(const {property,name} of props){
      const entry=form.rows.find(r=>r.property===property);
      assert.ok(entry);
      assert.deepEqual(requests.find(r=>r.property===property && r.name===name),{name,...entry});
      observed.add(property);
    }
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
  assert.deepEqual(observed,new Set(form.rows.map(r=>r.property)));
});
