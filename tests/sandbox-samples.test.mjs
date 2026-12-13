import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('../playground/sandbox/generate.mjs',import.meta.url));
const read = file => readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line));
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(),'nn-samples-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const run = (...args) => {
    const p = spawnSync(process.execPath,[script,...args],{encoding:'utf8',timeout:120000});
    assert.ifError(p.error);
    return p;
  };
  return {dir,run};
}
test('browser timeout preserves failure, releases Chrome and continues',
  {skip:!process.env.NN_TEST_PLAYWRIGHT},t=>{
    const {dir}=workspace(t), out=join(dir,'batch'), preload=join(dir,'timeout.cjs');
    writeFileSync(preload,`
      const cp=require('node:child_process'), exec=cp.execFile;
      const fs=require('node:fs'), copy=fs.copyFileSync;
      fs.copyFileSync=(source,target)=>{
        if(source.endsWith('browser.sqlite3')) throw new Error('archive read denied');
        return copy(source,target);
      };
      const chromium=require(process.env.NN_TEST_PLAYWRIGHT).chromium;
      const launch=chromium.launchServer.bind(chromium);
      let first=true;
      chromium.launchServer=async options=>{
        const server=await launch(options), child=server.process();
        if(first) require('node:fs').writeFileSync(__dirname+'/chrome.json',JSON.stringify({
          pid:child.pid,profile:child.spawnargs.find(x=>x.startsWith('--user-data-dir=')).slice(16)
        }));
        return server;
      };
      cp.execFile=function(file,args,options,cb){
        if(!first || !file.endsWith('/nn-browser')) return exec(file,args,options,cb);
        first=false;
        // Inject timeout termination only after both resources under test exist.
        const child=exec(file,args,options,(...result)=>{watcher.close(); cb(...result);});
        const ready=()=>{
          const pid=options.cwd+'/driver.pid';
          if(fs.existsSync(pid) && fs.statSync(pid).size && fs.existsSync(options.cwd+'/browser.sqlite3')){
            watcher.close();
            child.kill('SIGTERM');
          }
        };
        const watcher=fs.watch(options.cwd,ready);
        ready();
        return child;
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const p=spawnSync(process.execPath,['--require',preload,script,'browser',out],{encoding:'utf8',timeout:120000});
    assert.equal(p.status,1,p.stderr+p.stdout);
    const [failure]=read(join(out,'failures.jsonl'));
    assert.match(failure.error,/timeout/i);
    assert.equal(typeof failure.stdout,'string');
    assert.equal(typeof failure.stderr,'string');
    assert.equal(read(join(out,'archive-errors.jsonl'))[0].error,'archive read denied');
    assert.ok(Number(failure.driverPid)>1);
    assert.throws(()=>process.kill(Number(failure.driverPid),0),{code:'ESRCH'});
    assert.equal(read(join(out,'manifest.json'))[0].failures.length,1);
    const {evaluation}=JSON.parse(p.stdout);
    const lost=evaluation.runs.find(r=>r.id===failure.id);
    assert.equal(lost.outcome,'unknown');
    assert.equal(lost.operationCount,null);
    assert.equal(lost.decisionCount,null);
    assert.equal(evaluation.bySplit[failure.split].unknown,1);
    assert.equal(evaluation.bySplit[failure.split].planned,2);
    assert.equal(read(join(out,'verification.jsonl')).length,2);
    const [{pid,profile}]=read(join(dir,'chrome.json'));
    assert.ok(profile && !existsSync(profile));
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  });
test('executed click with a missing target is unknown, observed wrong label is a mismatch',
  {skip:!process.env.NN_TEST_PLAYWRIGHT},t=>{
  const {dir}=workspace(t);
  const out=join(dir,'browser'), preload=join(dir,'drop-target.cjs');
  writeFileSync(preload,`
    const cp=require('node:child_process'), exec=cp.execFile;
    const {DatabaseSync}=require('node:sqlite');
    cp.execFile=(file,args,opts,callback)=>exec(file,args,opts,(err,stdout,stderr)=>{
      if(file.endsWith('/nn-browser') && !err){
        const db=new DatabaseSync(args[args.indexOf('--db-path')+1]);
        try {
          const row=db.prepare("SELECT split_bucket FROM episodes WHERE run_id=?").get(JSON.parse(stdout).runId);
          const target=" WHERE (frame_id,elem_key) IN (SELECT before_frame_id,target_elem_key FROM receipts WHERE chosen_op='MOUSE_CLICK_AT')";
          if(row.split_bucket==='dev') db.exec('DELETE FROM viewport_elements'+target);
          if(row.split_bucket==='verification') db.exec("UPDATE viewport_elements SET visible_label='Other'"+target);
        } finally {db.close();}
      }
      callback(err,stdout,stderr);
    });
    require('node:module').syncBuiltinESMExports();
  `);
  const p=spawnSync(process.execPath,['--require',preload,script,'browser',out],{encoding:'utf8',timeout:180000});
  assert.equal(p.status,1,p.stderr+p.stdout);
  const {evaluation,mismatches}=JSON.parse(p.stdout);
  assert.deepEqual(evaluation.bySplit.dev,{planned:2,pass:1,mismatch:0,unknown:1});
  assert.deepEqual(evaluation.bySplit.verification,{planned:2,pass:1,mismatch:1,unknown:0});
  assert.equal(mismatches.length,1);
  assert.equal(read(join(out,'dev.jsonl')).length,1);
  assert.equal(read(join(out,'failures.jsonl'))[0].error,'Missing click target evidence');
});
test('missing result evidence stays unknown and cannot create a mismatch',t=>{
  const {dir}=workspace(t);
  const out=join(dir,'cli'), preload=join(dir,'omit.cjs');
  writeFileSync(preload,`
    const cp=require('node:child_process'), exec=cp.execFile;
    const omissions=['verifiedMatches','gaps'];
    cp.execFile=(file,args,opts,callback)=>exec(file,args,opts,(err,stdout,stderr)=>{
      const result=JSON.parse(stdout);
      if(omissions.length) delete result[omissions.shift()];
      callback(err,JSON.stringify(result),stderr);
    });
    require('node:module').syncBuiltinESMExports();
  `);
  const p=spawnSync(process.execPath,['--require',preload,script,'cli',out],{encoding:'utf8',timeout:30000});
  assert.equal(p.status,1,p.stderr+p.stdout);
  const {evaluation,mismatches,failures}=JSON.parse(p.stdout);
  assert.deepEqual(evaluation.bySplit.train,{planned:3,pass:1,mismatch:0,unknown:2});
  assert.deepEqual(mismatches,[]);
  assert.equal(failures.length,2);
  assert.equal(read(join(out,'train.jsonl')).length,1);
  assert.ok(read(join(out,'failures.jsonl')).every(f=>f.error==='Incomplete CLI evidence'));
});
test('a wrong line in a sandbox fixture stays a mismatch and produces one analysis event',t=>{
  const {dir}=workspace(t);
  const batch=join(dir,'dual-sandbox','test');
  mkdirSync(batch,{recursive:true});
  const preload=join(dir,'shift.cjs');
  writeFileSync(preload,`
    const fs=require('node:fs'), write=fs.writeFileSync;
    let shifted=false;
    fs.writeFileSync=(path,data,...args)=>{
      if(!shifted && String(path).endsWith('/repo/src/index.ts')){
        shifted=true;
        data='\\n'+data;
      }
      return write(path,data,...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const out=join(batch,'cli');
  const p=spawnSync(process.execPath,['--require',preload,script,'cli',out],{encoding:'utf8',timeout:30000});
  assert.equal(p.status,2,p.stderr+p.stdout);
  const {evaluation,mismatches,trainingApproved}=JSON.parse(p.stdout);
  assert.equal(trainingApproved,false);
  assert.deepEqual(evaluation.bySplit.train,{planned:3,pass:2,mismatch:1,unknown:0});
  const bad=evaluation.runs.filter(r=>r.outcome==='mismatch');
  assert.deepEqual(bad.map(r=>r.id),mismatches);
  assert.equal(bad[0].status,'achieved');
  const scan=()=>{
    const r=spawnSync('python3',['.agents/skills/nnanything-sample-analysis/scripts/triage.py',
      '--db',join(dir,'issues.db'),'scan','sandbox',dir],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr+r.stdout);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(scan().events,[{kind:'ANALYZE_ISSUE',source:'sandbox',runId:bad[0].runId,revision:0}]);
  assert.deepEqual(scan().events,[]);
  checkReproduction(dir,bad[0].runId);
});

test('changed sandbox input is rejected before invoking the native command',t=>{
  const {dir}=workspace(t);
  const guard=join(dir,'forbid-exec.cjs');
  writeFileSync(guard,`
    require('node:child_process').execFile=()=>{throw Error('UNREVIEWED_EXECUTION')};
    require('node:module').syncBuiltinESMExports();
  `);
  const capture={domain:'cli',id:'cli/exported-constant/symbols',split:'train',
    source:'exported-constant',input:{},expected:{}};
  const p=spawnSync(process.execPath,['--require',guard,'playground/sandbox/reproduce.mjs'],
    {encoding:'utf8',input:JSON.stringify(capture)});
  assert.notEqual(p.status,0);
  assert.match(p.stderr,/FIXTURE_CHANGED/);
  assert.doesNotMatch(p.stderr,/UNREVIEWED_EXECUTION/);
});

function checkReproduction(dir,id) {
  const call=(op,input,code=0)=>{
    const result=spawnSync('python3',['.agents/skills/nnanything-sample-analysis/scripts/triage.py',
      '--db',join(dir,'issues.db'),op,'sandbox',id,...(op==='reproduce'?['--revision','1']:[])],
      {encoding:'utf8',input:JSON.stringify(input),timeout:60000});
    assert.equal(result.status,code,result.stderr+result.stdout);
    return JSON.parse(result.stdout);
  };
  assert.equal(call('reproduce',undefined,2).error,'STALE_REVISION');
  call('review',{revision:0,step:0,layer:'unknown',cause:'unknown',truth:'missing',
    coverage:'unknown',replay:'safe',proof:'unknown',evidence:'comparison',evidenceRefs:['terminal'],
    next:'reproduce',reproduce:'sandbox',retest:false,newSample:false,sampleTarget:'none',training:'blocked'});
  const result=call('reproduce');
  assert.notEqual(result.runId,id);
  assert.equal(result.matchesExpected,true);
  assert.equal(call('reproduce',undefined,2).error,'ALREADY_REPRODUCED');
  assert.deepEqual(call('show').experiments[0].result,result);
  assert.equal(call('show').reviews.length,1);
  if(call('show').domain==='cli'){
    const original=call('show');
    const comparison={...original.reviews[0].facts,revision:1,next:'retain_unconfirmed',
      reproduce:'none',evidenceRefs:['reproduction']};
    const db=join(dir,'issues.db'), before=join(dir,'before.db');
    copyFileSync(db,before);
    assert.equal(call('review',comparison).revision,2);
    copyFileSync(before,db);
    const rows=read(original.path);
    rows[original.line-1].evidence.decisionPath[0].op='RG_CALLSITE';
    writeFileSync(original.path,rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
    assert.equal(call('review',comparison,2).error,'EVIDENCE_CONFLICT');
    assert.equal(call('show').reviews.length,1);
  }
}
for (const domain of ['cli','browser']) {
  test('sample sandbox '+domain,{skip:domain==='browser' && !process.env.NN_TEST_PLAYWRIGHT},t=>{
    const {dir,run}=workspace(t), out=join(dir,domain);
    const p=run(domain,out);
    assert.equal(p.status,0,p.stderr+p.stdout);
    const {evaluation}=JSON.parse(p.stdout);
    if(domain==='browser') {
      const sample=read(join(out,'train.jsonl')).find(row=>row.evidence.status==='Achieved');
      const path=join(dir,'dual-sandbox','controlled','browser');
      mkdirSync(path,{recursive:true});
      writeFileSync(join(path,'train.jsonl'),JSON.stringify({...sample,matchesExpected:false}));
      const registered=spawnSync('python3',['.agents/skills/nnanything-sample-analysis/scripts/triage.py',
        '--db',join(dir,'issues.db'),'scan','sandbox',dir],{encoding:'utf8'});
      assert.equal(registered.status,0,registered.stderr+registered.stdout);
      checkReproduction(dir,sample.evidence.runId);
    }
    assert.equal(evaluation.contract.mode,'measure_only');
    assert.deepEqual(evaluation,read(join(out,'manifest.json'))[0].evaluation);
    const sources=new Map();
    for(const split of ['train','dev','verification']) {
      const rows=read(join(out,split+'.jsonl'));
      assert.ok(rows.length>=2);
      const summary=evaluation.bySplit[split];
      assert.deepEqual(summary,{planned:rows.length,pass:rows.length,mismatch:0,unknown:0});
      for(const row of rows) {
        const metric=evaluation.runs.find(r=>r.id===row.id);
        assert.equal(metric.runId,row.evidence.runId);
        assert.equal(metric.split,split);
        assert.equal(metric.status,row.evidence.status);
        assert.equal(metric.outcome,'pass');
        assert.ok(metric.elapsedMs>=0 && Number.isFinite(metric.elapsedMs));
        if(domain==='browser'){
          assert.equal(metric.operationCount,row.receipts.length);
          assert.equal(metric.decisionCount,row.steps.length);
          if(metric.status==='PausedHuman') assert.equal(metric.operationCount,0);
        } else if(row.input.command==='search'){
          assert.equal(metric.operationCount,1);
          assert.equal(metric.decisionCount,0);
        } else {
          assert.equal(metric.operationCount,row.evidence.stepsExecuted);
          assert.ok(metric.decisionCount>0);
        }
        assert.equal(row.domain,domain);
        assert.equal(row.split,split);
        assert.equal(row.status,'rule_proposed');
        assert.ok(row.evidence.runId && row.matchesExpected);
        assert.ok(!sources.has(row.source) || sources.get(row.source)===split);
        sources.set(row.source,split);
      }
      if(domain==='cli') {
        assert.ok(rows.some(r=>r.evidence.status==='not_found'));
        assert.ok(rows.some(r=>r.evidence.verifiedMatches?.some(m=>m.receiptId)));
      } else {
        assert.ok(rows.some(r=>r.evidence.status==='Achieved'));
        assert.ok(rows.some(r=>r.evidence.status==='PausedHuman' && r.evidence.stopReason==='RISK_CONTROL_DETECTED'));
        for(const r of rows) {
          assert.ok(r.steps.length && r.steps.every(s=>s.candidates[s.chosen_idx].op===s.chosen_op));
          if(r.evidence.status==='PausedHuman') assert.deepEqual(r.steps.map(s=>s.chosen_op),['PAUSE_NEEDS_HUMAN']);
        }
      }
    }
    assert.notEqual(run(domain,out).status,0);
    assert.ok(existsSync(join(out,'manifest.json')));
  });
}
test('geometry replay quarantines captures, strips content and rejects invalid rectangles',
  {skip:!process.env.NN_TEST_PLAYWRIGHT},t=>{
    const {dir,run}=workspace(t), out=join(dir,'capture'), file=join(dir,'private.json');
    const item={tag:'input',textSummary:'PRIVATE',id:'PRIVATE',contextRef:'PRIVATE',clippedRect:{x:-5,y:-1713,width:50,height:12}};
    const bundle={kind:'nnanything.browser-capture-bundle.v1',currentContextRef:'PRIVATE',
      evidenceSidecar:{PRIVATE:item,other:{...item,contextRef:'inactive'}}};
    writeFileSync(file,JSON.stringify(bundle));
    const p=run('replay',out,file);
    assert.equal(p.status,0,p.stderr);
    const [row]=read(join(out,'quarantine.jsonl'));
    assert.equal(row.status,'unlabeled');
    assert.equal(row.objects.length,1);
    assert.deepEqual(row.objects[0],item.clippedRect);
    for(const f of ['quarantine.jsonl','manifest.json']) assert.ok(!readFileSync(join(out,f),'utf8').includes('PRIVATE'));
    assert.ok(!existsSync(join(out,'train.jsonl')));
    item.clippedRect.width='PRIVATE';
    writeFileSync(file,JSON.stringify(bundle));
    assert.notEqual(run('replay',join(dir,'bad'),file).status,0);
    assert.ok(!existsSync(join(dir,'bad','manifest.json')));
  });
