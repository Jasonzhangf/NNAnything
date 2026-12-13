import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,existsSync,rmSync,copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';

const root='application/browser-runner';
const entry=root+'/collect.mjs';
const input={goal:'collect',source:'github',query:'a & #春+/',count:5};
const invoke=(request,args=[],script=entry)=>spawnSync(process.execPath,[script,...args],{input:JSON.stringify(request),encoding:'utf8'});
const compile=(...args)=>{
  const p=invoke(...args);
  assert.equal(p.status,0,p.stderr);
  return JSON.parse(p.stdout);
};
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'nn-collect-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('short goals compile to typed, bounded single-query collection',()=>{
  for(const [source,host,param] of [
    ['google','www.google.com','q'],['bing','www.bing.com','q'],['baidu','www.baidu.com','wd'],
    ['duckduckgo','duckduckgo.com','q'],['github','github.com','q'],['wikipedia','en.wikipedia.org','search'],
    ['weibo','s.weibo.com','q'],['xiaohongshu','www.xiaohongshu.com','keyword']]){
    const spec=compile({...input,source});
    const url=new URL(spec.url);
    assert.equal(url.hostname,host);
    assert.deepEqual(url.searchParams.getAll(param),[input.query]);
    assert.equal(spec.profileId,['weibo','xiaohongshu'].includes(source)?'media-default':'iso-search');
    assert.equal(spec.conditions.length,1);
    assert.equal(spec.conditions[0].targetCount,5);
    assert.equal(spec.conditions[0].kind,'extract_items');
  }
  assert.equal(new URL(compile(input).url).searchParams.get('type'),'repositories');
  assert.equal(compile({...input,source:'weibo',object:'post'}).followNextPage,true);
  assert.equal(compile({...input,source:'duckduckgo'}).loadMore,true);
  assert.equal(compile({...input,source:'baidu'}).followNextPage,undefined);
});
test('unsupported requests fail before the database opens',t=>{
  const db=join(fixture(t),'untouched.db');
  for(const extra of [{goal:'publish'},{source:'other'},{count:0},{count:1.5},{query:'  '},
    {source:'weibo',fields:['author']},{profileId:'Default'},{constraints:{stopOnRisk:false}},
    {source:'page'},{object:'comment'},{constraints:{deduplicate:false}}]){
    const result=invoke({...input,...extra},['--run','--db-path',db]);
    assert.equal(result.status,4,result.stderr);
    if(extra.constraints) assert.match(result.stderr,/TABLE_GUARD_DENIED/);
    assert.equal(result.stdout,'');
    assert.ok(!existsSync(db));
  }
});

test('invalid page anchors are refused before execution',t=>{
  const dir=fixture(t),page=join(dir,'page.json'),db=join(dir,'untouched.db');
  const goal=JSON.parse(readFileSync('.agents/skills/nn-page-search/assets/search-links.json'));
  goal.searchResults.itemPathPrefix='/';
  writeFileSync(page,JSON.stringify(goal));
  const result=invoke({...input,source:'page'},['--page',page,'--run','--db-path',db]);
  assert.equal(result.status,4);
  assert.match(result.stderr,/INVALID_PAGE_TEMPLATE/);
  assert.ok(!existsSync(db));
});

test('media hosts cannot enter the ordinary form operation',t=>{
  const dir=fixture(t),page=join(dir,'form.json'),db=join(dir,'blocked.db');
  const goal=JSON.parse(readFileSync('.agents/skills/nn-page-search/assets/search-links.json'));
  for(const url of ['https://s.weibo.com/weibo?q=rust','https://weibo.com/',
    'https://www.xiaohongshu.com./search_result','https://m.xiaohongshu.com/']){
    writeFileSync(page,JSON.stringify({...goal,url}));
    const result=invoke({...input,source:'page'},['--page',page,'--run','--db-path',db]);
    assert.equal(result.status,4);
    assert.match(result.stderr,/TABLE_GUARD_DENIED/);
    assert.ok(!existsSync(db));
  }
});

test('full route table controls the public entry and conflicts open no database',t=>{
  const dir=fixture(t), script=join(dir,'collect.mjs'),table=join(dir,'search-routes.mjs');
  copyFileSync(entry,script);
  const rows=readFileSync(root+'/search-routes.mjs','utf8');
  const before=compile(input);
  writeFileSync(table,rows.replace('maxSteps:480','maxSteps:123'));
  assert.equal(compile(input,[],script).maxSteps,123);
  assert.equal(before.maxSteps,480);
  writeFileSync(table,rows+'\nsearchRoutes.push(...searchRoutes.slice());\n');
  const db=join(dir,'refused.db');
  const conflict=invoke(input,['--run','--db-path',db],script);
  assert.equal(conflict.status,4);
  assert.match(conflict.stderr,/TABLE_RULE_AMBIGUOUS/);
  assert.ok(!existsSync(db));
});

test('short page goal equals explicit goal and runs through the original browser and evidence path',
  {skip:!process.env.NN_TEST_PLAYWRIGHT,timeout:120000},async t=>{
    const dir=fixture(t),page=join(dir,'page.json');
    const rows=Array.from({length:5},(_,i)=>'<p><a href="/post/'+i+'">Result '+i+'</a></p>');
    const four=rows.slice(0,4).join('');
    const scenes={
      visible:rows.join(''),
      below:four+'<div style="height:825px"></div>'+rows[4],
      waiting:four+'<div id="busy" aria-busy="true">Loading</div><template id="item">'+rows[4]+
        '</template><script>setTimeout(()=>busy.replaceWith(item.content.cloneNode(true)),1200)</script>',
      end:four+rows[0],
      risk:four+'<div style="height:825px"></div><p>请完成安全验证</p>'+rows[4],
    };
    let scene;
    const server=createServer((req,res)=>{
      const url=new URL(req.url,'http://localhost');
      res.setHeader('Content-Type','text/html;charset=utf-8');
      if(url.pathname==='/') return res.end('<form action="/search"><input type="search" name="q"><button>Search</button></form>');
      if(url.pathname==='/search' && url.searchParams.get('q')==='spring') return res.end('<main>'+scenes[scene]+'</main>');
      res.writeHead(404);res.end();
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(()=>server.close());
    const explicit=JSON.parse(readFileSync('.agents/skills/nn-page-search/assets/search-links.json'));
    explicit.url='http://127.0.0.1:'+server.address().port+'/';
    explicit.maxSteps=16;
    explicit.sourceFamily='sandbox:search-demo';
    const template=structuredClone(explicit);
    template.conditions[0].expectedValue='sample';template.conditions[2].targetCount=1;
    writeFileSync(page,JSON.stringify(template));
    const request={goal:'collect',source:'page',query:'spring',count:5};
    assert.deepEqual(compile(request,['--page',page]),explicit);
    for(scene of Object.keys(scenes)){
      const db=join(dir,scene+'.db');
      const proc=spawn(process.execPath,[entry,'--page',page,'--run','--db-path',db],{
        env:{...process.env,NN_BROWSER_BACKEND:'http-viewport',NN_BROWSER_PLAYWRIGHT:process.env.NN_TEST_PLAYWRIGHT}});
      let out='',err='';
      proc.stdout.on('data',data=>out+=data);proc.stderr.on('data',data=>err+=data);
      proc.stdin.end(JSON.stringify(request));
      const [code]=await once(proc,'close');
      const run=JSON.parse(out);
      const trace=spawnSync('dist/bin/nn-browser',['trace','--db-path',db,'--run-id',run.runId,'--items'],{encoding:'utf8'});
      assert.equal(trace.status,0,trace.stderr);
      const {items,steps,frames}=JSON.parse(trace.stdout);
      const ops=steps.map(s=>s.op);
      console.log(scene,run.runId,run.splitBucket,run.status,run.stopReason,items.length,ops.join(','));
      const complete=['visible','below','waiting'].includes(scene);
      assert.equal(code,complete?0:3,err+out);
      assert.equal(run.status,complete?'Achieved':scene==='risk'?'PausedHuman':'Unachievable');
      assert.equal(items.length,complete?5:4);
      assert.equal(new Set(items.map(i=>i.itemKey)).size,items.length);
      assert.ok(ops.includes('KEY_TYPE_TEXT'));
      assert.equal(ops.includes('WHEEL_SCROLL'),['below','risk'].includes(scene));
      if(scene==='waiting') assert.ok(ops.includes('WAIT_VISUAL_SETTLE'));
      if(scene==='risk'){
        assert.equal(run.stopReason,'RISK_CONTROL_DETECTED');
        assert.equal(frames.find(f=>f.hasCaptchaBarrier).stepIdx,steps.at(-1).stepIdx);
        assert.equal(ops.at(-1),'PAUSE_NEEDS_HUMAN');
      }
      for(const item of items){
        const step=steps[item.stepIdx];
        assert.equal(step.op,'EXTRACT_VIEWPORT_BATCH');
        assert.equal(item.receiptId,step.receiptId);
        assert.equal(item.frameId,step.afterFrameId);
        assert.equal(item.evidenceStatus,'observed');
        assert.equal(JSON.parse(item.fieldsJson).query,'spring');
      }
    }
  });
