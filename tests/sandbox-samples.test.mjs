import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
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
    assert.equal(read(join(out,'verification.jsonl')).length,2);
    const [{pid,profile}]=read(join(dir,'chrome.json'));
    assert.ok(profile && !existsSync(profile));
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  });
for (const domain of ['cli','browser']) {
  test('sample sandbox '+domain,{skip:domain==='browser' && !process.env.NN_TEST_PLAYWRIGHT},t=>{
    const {dir,run}=workspace(t), out=join(dir,domain);
    const p=run(domain,out);
    assert.equal(p.status,0,p.stderr+p.stdout);
    const sources=new Map();
    for(const split of ['train','dev','verification']) {
      const rows=read(join(out,split+'.jsonl'));
      assert.ok(rows.length>=2);
      for(const row of rows) {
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
