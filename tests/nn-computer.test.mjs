import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,mkdirSync,watch,existsSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('macOS desktop operations use one table and verify a disposable native window',
  {skip:process.platform!=='darwin'}, t=>{
  const dir=mkdtempSync(join(tmpdir(),'nn-computer-'));
  const bin=join(dir,'nn-computer'), table=join(dir,'nn-computer.operations.json');
  const app=join(dir,'Practice.app'), contents=join(app,'Contents');
  const bundleId='org.nnanything.practice.p'+process.pid;
  let pid;
  const stop=join(dir,'stop');
  writeFileSync(stop,'');
  t.after(async ()=>{
    try {
      await new Promise((resolve,reject)=>{
        const monitor=watch(dir,()=>{
          if(existsSync(join(dir,'done'))) finish();
        });
        const timer=setTimeout(()=>finish(new Error('Fixture failed to close')),5000);
        function finish(err){
          clearTimeout(timer);
          monitor.close();
          if(err) reject(err); else resolve();
        }
        writeFileSync(stop,'stop');
        if(!pid) finish();
      });
    } finally {
      if(pid) exec('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',['-u',app]);
      rmSync(dir,{recursive:true,force:true});
    }
  });
  function exec(cmd,args,input){
    const r=spawnSync(cmd,args,{encoding:'utf8',input,timeout:60000});
    assert.ifError(r.error);
    return r;
  }
  const build=exec('sh',['scripts/build-computer.sh',dir]);
  assert.equal(build.status,0,build.stderr);
  const call=(op,params={},code=0)=>{
    const r=exec(bin,[],JSON.stringify({op,...params}));
    assert.equal(r.status,code,op+' '+r.stderr+' '+r.stdout);
    return JSON.parse(r.stdout);
  };
  const rules=JSON.parse(readFileSync(table));
  const list=rules.find(r=>r.when.op==='app.list');
  list.plan.action='displays';
  writeFileSync(table,JSON.stringify(rules));
  assert.ok(call('app.list').displays.length);
  writeFileSync(table,readFileSync('lib/adapters/computer-use/operations.json'));
  assert.equal(call('app.select',{bundleId},2).error,'NOT_FOUND');
  mkdirSync(join(contents,'MacOS'),{recursive:true});
  writeFileSync(join(contents,'Info.plist'),`<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>${bundleId}</string>
    <key>CFBundleExecutable</key><string>Practice</string>
    <key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
  const fixture=exec('swiftc',['tests/fixtures/desktop.swift','-o',join(contents,'MacOS','Practice')]);
  assert.equal(fixture.status,0,fixture.stderr);
  const initial=call('app.list').apps.find(x=>x.active);
  assert.ok(call('display.list').displays.length);
  assert.equal(call('app.nonsense',{},4).error,'TABLE_NO_MATCH');
  const absent=join(dir,'missing.app');
  const alias=join(dir,'alias.app');
  symlinkSync(absent,alias);
  for(const path of [absent,alias]) assert.equal(call('app.open',{path},4).error,'LOCAL_VOLUME_UNCONFIRMED');
  assert.equal(call('app.select',{bundleId},2).error,'NOT_FOUND');
  const opened=call('app.open',{path:app});
  pid=opened.app.pid;
  const selected=call('app.select',{bundleId}).app;
  assert.equal(selected.pid,pid);
  assert.ok(Number.isSafeInteger(selected.started) && selected.started>0);
  assert.equal(call('app.list').apps.find(x=>x.pid===pid).started,selected.started);
  const ref={app:selected};
  assert.equal(call('app.activate',{...ref,app:{...selected,started:0}},2).error,'STALE_APP');
  assert.equal(call('app.activate',ref).app.active,true);
  assert.equal(call('app.current').app.pid,pid);
  const w={...ref,window:'Practice'};
  const before=call('window.list',ref).windows.find(x=>x.title==='Practice');
  assert.ok(before);
  assert.equal(call('window.focus',w).focused,true);
  const moved=call('window.move',{...w,x:before.x+10,y:before.y+10}).frame;
  assert.equal(moved.x,before.x+10);
  assert.equal(moved.width,before.width);
  const sized=call('window.resize',{...w,width:510,height:310}).frame;
  assert.equal(sized.height,310);
  assert.equal(sized.y,moved.y);
  assert.equal(call('window.resize',{...w,width:-5,height:310},4).error,'INVALID_SIZE');
  assert.equal(call('window.list',ref).windows.find(x=>x.title==='Practice').width,510);
  const field={...w,role:'AXTextField',id:'query'};
  assert.equal(call('element.list',{...w,role:'AXButton'}).elements.filter(x=>x.title==='Same').length,2);
  assert.equal(call('element.press',{...w,role:'AXButton',title:'Same',identifier:'go'},4).error,'UNKNOWN_FIELD');
  assert.equal(call('element.find',field).element.id,'query');
  assert.equal(call('element.find',{...field,id:'missing'},2).error,'NOT_FOUND');
  assert.equal(call('element.press',{...w,role:'AXButton',title:'Same'},2).error,'AMBIGUOUS');
  const text='测试 Alpha 42';
  assert.equal(call('text.set',{...field,text}).verified,true);
  assert.equal(call('element.read',field).value,text);
  const button={...w,role:'AXButton',id:'go'};
  const output={...w,role:'AXStaticText',id:'result'};
  const option={...w,role:'AXCheckBox',id:'option'};
  assert.equal(call('element.find',option).element.id,'option');
  assert.equal(call('element.press',option,4).error,'TABLE_NO_MATCH');
  assert.equal(call('text.set',{...button,text},4).error,'TABLE_NO_MATCH');
  assert.equal(call('element.read',output).value,'Ready');
  const press=rules.find(r=>r.when.op==='element.press');
  writeFileSync(table,JSON.stringify([...rules,press]));
  assert.match(call('element.press',button,4).error,/TABLE_RULE_AMBIGUOUS/);
  writeFileSync(table,readFileSync('lib/adapters/computer-use/operations.json'));
  assert.equal(call('element.read',output).value,'Ready');
  assert.equal(call('element.press',button).status,'dispatched');
  assert.equal(call('element.read',output).value,'Result '+text);
  if(initial && call('app.list').apps.some(x=>x.active && x.pid===pid)) call('app.activate',{app:initial});
});
