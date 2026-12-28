import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync,existsSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';

test('runtime memory records accepted episodes and compares independent splits without replay',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'browser-memory-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=join(dir,'state.sqlite3'),root=db+'.memory';
  const cli=(...args)=>spawnSync('dist/bin/nn-browser',args,{encoding:'utf8',
    env:{...process.env,NN_BROWSER_BACKEND:'http-viewport'}});
  const recall=split=>cli('memory','--db-path',db,'--split',split);
  assert.equal(recall('train').status,1);
  assert.equal(existsSync(db),false);
  const run=(n,split='train',family='PRIVATE-family',driver='application/browser-runner/driver.mjs')=>
    cli('run','--run-id','../PRIVATE-'+n,'--db-path',db,'--model-path','dist/models/nn-browser-policy.nnbin',
      '--driver-path',driver,'--goal',JSON.stringify({url,profileId:'iso-PRIVATE',
        splitBucket:split,sourceFamily:family,conditions:[{kind:'click_target',expectedValue:'PRIVATE-action'},
          {kind:'reach_text',expectedValue:'PRIVATE-result'}]}));
  const spec={vw:800,vh:600,nodes:[{id:'PRIVATE-key',tag:'button',role:'button',surfaceKind:'control',
    label:'PRIVATE-action',x:50,y:50,w:160,h:44,onClickEffect:{addTexts:['PRIVATE-result']}}]};
  // spawnSync blocks this thread, so serve the fixture off-thread.
  const fixture=new Worker(`
    const {parentPort,workerData}=require('node:worker_threads');
    const server=require('node:http').createServer((req,res)=>{
      res.writeHead(200,{'Content-Type':'text/html;charset=utf-8'});
      res.end(workerData);
    });
    server.listen(0,'127.0.0.1',()=>parentPort.postMessage(server.address().port));
  `,{eval:true,workerData:'<script id="nn-viewport-spec" type="application/json">'+JSON.stringify(spec)+'</script>'});
  t.after(()=>fixture.terminate());
  const [port]=await once(fixture,'message');
  const url=`http://127.0.0.1:${port}/PRIVATE.html`;
  const first=run(1);
  assert.equal(first.status,0,first.stderr+first.stdout);
  const folder=join(root,'train');
  const [file]=readdirSync(folder);
  const raw=readFileSync(join(folder,file),'utf8');
  assert.doesNotMatch(file+raw,/PRIVATE/);
  const row=JSON.parse(raw);
  assert.equal(row.trainingApproved,false);
  assert.deepEqual(row.goal.map(c=>c.kind),['click_target','reach_text']);
  assert.deepEqual(row.steps.map(s=>s.op),JSON.parse(first.stdout).steps.map(s=>s.op));
  assert.ok(row.steps[0].receiptId && row.steps[0].beforeFrameId && row.steps[0].afterFrameId);
  assert.ok(row.frames.some(f=>f.frameId===row.steps[0].beforeFrameId));
  assert.ok(row.frames.some(f=>f.frameId===row.steps[0].afterFrameId));
  assert.equal(row.steps.at(-1).receiptId,null);
  assert.equal(run(2).status,0);
  assert.equal(run(3,'train','PRIVATE-family',join(dir,'missing.mjs')).status,3);
  assert.equal(run(4,'verification','PRIVATE-independent').status,0);
  rmSync(join(folder,file));
  const result=recall('train');
  assert.equal(result.status,0,result.stderr);
  assert.doesNotMatch(result.stdout,/PRIVATE/);
  const report=JSON.parse(result.stdout);
  assert.equal(report.groups.length,1);
  assert.equal(report.groups[0].episodes.length,3);
  const draft=(episodes,stepIdx=0,when)=>spawnSync('python3',['.agents/skills/nnanything-sample-analysis/scripts/draft.py','--db-path',db],{
    encoding:'utf8',input:JSON.stringify({head:'action_selection',operation:'MOUSE_CLICK_AT',when,
      evidence:episodes.map(e=>({episodeRef:e.episodeRef,stepIdx:e.status==='Achieved'?stepIdx:null}))})});
  const episodes=report.groups[0].episodes;
  const good=draft(episodes);
  assert.equal(good.status,0,good.stderr);
  const candidate=JSON.parse(good.stdout);
  assert.equal(candidate.trainingApproved,false);
  assert.equal(candidate.examples.length,2);
  assert.equal(candidate.examples[0].input.goal[0].observed,undefined);
  assert.equal(candidate.unresolved.length,1);
  assert.equal(draft(episodes,0,{field:'exposedButtons',equals:1}).status,0);
  assert.notEqual(draft(episodes,0,{field:'exposedButtons',equals:0}).status,0);
  assert.notEqual(draft(episodes,0,{field:'status',equals:true}).status,0);
  assert.doesNotMatch(good.stdout,/PRIVATE/);
  assert.match(draft(episodes.slice(0,2)).stderr,/INCOMPLETE_GROUP/);
  assert.match(draft(episodes.slice(1)).stderr,/INCOMPLETE_GROUP/);
  assert.notEqual(draft([row,row]).status,0);
  assert.notEqual(draft(episodes,1).status,0);
  assert.equal(report.groups[0].episodes.filter(e=>e.status==='Achieved').length,2);
  assert.ok(report.groups[0].episodes.some(e=>!e.observationComplete && !e.steps.length));
  assert.equal(existsSync(join(folder,file)),false);
  assert.equal(cli('memory','--db-path',db,'--split','train','--rebuild').status,0);
  assert.equal(readFileSync(join(folder,file),'utf8'),raw);
  assert.equal(readdirSync(folder).length,3);
  assert.equal(JSON.parse(recall('verification').stdout).groups[0].episodes.length,1);
  assert.notEqual(draft(JSON.parse(recall('verification').stdout).groups[0].episodes).status,0);
  assert.equal(run(5,'dev').status,0);
  assert.equal(JSON.parse(recall('train').stdout).groups[0].sourceConflict,true);
  assert.match(draft(episodes).stderr,/SOURCE_CONFLICT/);
  assert.equal(recall('all').status,1);
  rmSync(root,{recursive:true});
  writeFileSync(root,'blocked');
  const blocked=run(6);
  assert.equal(blocked.status,0);
  assert.equal(JSON.parse(blocked.stdout).status,'Achieved');
  assert.match(blocked.stderr,/MEMORY_INDEX_WRITE_ERROR/);
  rmSync(root);
  assert.equal(JSON.parse(recall('train').stdout).groups[0].episodes.length,4);
  assert.equal(existsSync(root),false);
});
