import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,cpSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';

test('isolated extension records only confirmed demonstration segments', {skip:!process.env.NN_TEST_PLAYWRIGHT}, async t=>{
  const {chromium}=createRequire(import.meta.url)(process.env.NN_TEST_PLAYWRIGHT);
  const tmp=mkdtempSync(join(tmpdir(),'nn-demo-'));
  const ext=join(tmp,'extension');
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  cpSync('artifacts/chrome-extension',ext,{recursive:true});
  // Grant just this local fixture in the test copy instead of clicking browser chrome.
  const manifest=JSON.parse(readFileSync(join(ext,'manifest.json')));
  assert.deepEqual(manifest.permissions,['activeTab','scripting']);
  assert.equal(manifest.host_permissions,undefined);
  manifest.host_permissions=['http://127.0.0.1/*'];
  writeFileSync(join(ext,'manifest.json'),JSON.stringify(manifest));
  const server=createServer((req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end('<input type="search"><button id="wrong">Wrong</button><button id="ok" onclick="this.disabled=true">Submit</button><p>SECRET-PAGE</p>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const context=await chromium.launchPersistentContext(join(tmp,'profile'),{
    executablePath:process.env.NN_TEST_CHROMIUM,headless:true,
    ignoreDefaultArgs:['--disable-extensions'],args:['--headless=new','--disable-extensions-except='+ext,'--load-extension='+ext]});
  t.after(async()=>context.close());
  const worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker',{timeout:10000});
  const page=context.pages()[0];
  const evidence=async name=>{
    if(process.env.NN_DEMO_EVIDENCE) await page.locator('#nn-demonstration').screenshot({
      path:join(process.env.NN_DEMO_EVIDENCE,name+'.png')});
  };
  await page.goto('http://127.0.0.1:'+server.address().port);
  const inject=()=>worker.evaluate(async()=>{
    const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
    await chrome.scripting.executeScript({target:{tabId:tab.id},files:['content.js']});
  });
  const button=label=>page.getByRole('button',{name:label,exact:true});
  const click=async label=>{
    if(label==='操作示范') return button(label).click({timeout:4000});
    const point=await worker.evaluate(async label=>{
      const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
      const [entry]=await chrome.scripting.executeScript({target:{tabId:tab.id},args:[label],func:async label=>{
        const root=chrome.dom.openOrClosedShadowRoot(document.querySelector('#nn-demonstration'));
        if(root.querySelector('header')?.textContent.includes('正在保存')){
          await new Promise(resolve=>{
            const observer=new MutationObserver(()=>{observer.disconnect();resolve();});
            observer.observe(root,{subtree:true,childList:true});
          });
        }
        const b=[...root.querySelectorAll('button')].find(b=>b.textContent===label && !b.disabled);
        if(!b) return {error:root.textContent.slice(-170)};
        const r=b.getBoundingClientRect();
        return {x:r.x+r.width/2,y:r.y+r.height/2};
      }});
      return entry.result;
    },label);
    assert.ok(point?.x,label+' '+point?.error);
    await page.mouse.click(point.x,point.y);
  };
  await inject();
  await click('操作示范');
  await evidence('ready');
  await click('开始示范');
  await evidence('recording');
  await click('移到左侧');
  assert.ok((await page.locator('#nn-demonstration').boundingBox()).x<40);
  await click('移到右侧');
  await page.locator('input').click();
  await page.keyboard.type('SECRET-VALUE');
  await page.locator('#wrong').click();
  await click('撤销上一步');
  await evidence('undo');
  await page.locator('#wrong').click();
  await click('继续示范');
  await page.locator('#ok').click();
  await click('完成');
  await evidence('review');
  await click('确认完成并保存');
  const opened=context.waitForEvent('page',{timeout:5000});
  await click('查看已保存示范');
  const library=await opened;
  await library.waitForURL(new URL('library.html',worker.url()).href,{timeout:4000});
  await library.getByText('导出 JSON').waitFor({timeout:4000});
  const download=library.waitForEvent('download');
  await library.getByText('导出 JSON').click();
  const data=readFileSync(await (await download).path(),'utf8');
  assert.doesNotMatch(data,/SECRET|127\.0\.0\.1|wrong/i);
  const demo=JSON.parse(data);
  if(process.env.NN_DEMO_EVIDENCE) writeFileSync(join(process.env.NN_DEMO_EVIDENCE,'demo.json'),data);
  assert.equal(demo.trainingApproved,false);
  assert.deepEqual(demo.steps.map(s=>s.op),['MOUSE_CLICK_AT','KEY_TYPE_TEXT','MOUSE_CLICK_AT']);
  assert.equal(demo.steps.at(-1).segment,2);
  assert.equal(demo.steps.at(-1).after.enabled,false);
  assert.equal(demo.steps[0].targetRef,demo.steps[1].targetRef);
  assert.equal(demo.steps[0].before.focused,false);
  assert.equal(demo.steps[0].after.focused,true);
  const analyze=data=>spawnSync('python3',['.agents/skills/nnanything-sample-analysis/scripts/demonstration.py'],
    {input:JSON.stringify(data),encoding:'utf8'});
  const replay=analyze(demo);
  assert.equal(replay.status,0,replay.stderr);
  assert.equal(JSON.parse(replay.stdout).segments.length,2);
  assert.notEqual(analyze({...demo,trainingApproved:true}).status,0);
  assert.notEqual(analyze({...demo,url:'unexpected'}).status,0);
  demo.steps[0].markedError=true;
  assert.equal(JSON.parse(analyze(demo).stdout).segments[0].steps[0].review,'reported_error');
  await page.bringToFront();
  await click('关闭');
  await inject();
  await click('操作示范');
  await click('开始示范');
  await page.locator('#wrong').click();
  await click('取消');
  await click('放弃并删除');
  await inject();
  await click('操作示范');
  await click('开始示范');
  await page.locator('#wrong').click();
  await click('完成');
  await click('从这里重做');
  await click('继续示范');
  await page.evaluate(()=>{const input=document.createElement('input');input.type='password';document.body.append(input);});
  await page.locator('input[type=password]').fill('PRIVATE');
  await evidence('paused');
  await click('继续示范');
  await evidence('blocked');
  await click('取消');
  await click('放弃并删除');
  await page.locator('input[type=password]').evaluate(el=>el.remove());
  await inject();
  await click('操作示范');
  await click('开始示范');
  for(const kind of ['payment','open','closed']){
    await page.evaluate(kind=>{
      const el=document.createElement(kind==='payment'?'select':'div');
      el.id='fixture';
      if(kind==='payment'){
        el.setAttribute('autocomplete','billing cc-exp-month');
        el.append(new Option('01'),new Option('02'));
      }else{
        const password=document.createElement('input');
        password.type='password';
        el.attachShadow({mode:kind}).append(password);
        el.style.width='130px';
      }
      document.body.prepend(el);
    },kind);
    if(kind==='payment') await page.locator('#fixture').selectOption('02');
    else await page.locator('#fixture').click({position:{x:12,y:10}});
    await page.locator('#fixture').evaluate(el=>el.remove());
    await click('继续示范');
  }
  await page.locator('#ok').evaluate(b=>b.disabled=false);
  await page.locator('#ok').click();
  await click('完成');
  await click('确认完成并保存');
  await click('关闭');
  await library.reload();
  await library.getByText('未指定任务 · 1 步 · 待分析',{exact:true}).waitFor({timeout:4000});
  const only=library.locator('article').filter({hasText:'未指定任务 · 1 步'});
  const second=library.waitForEvent('download');
  await only.getByText('导出 JSON').click();
  assert.deepEqual(JSON.parse(readFileSync(await (await second).path(),'utf8')).steps.map(s=>s.kind),['button']);
  library.once('dialog',d=>d.accept());
  await only.getByText('删除').click();
  await only.waitFor({state:'detached'});
  await page.bringToFront();
  await inject();
  await click('操作示范');
  await click('开始示范');
  await page.locator('#wrong').click();
  await page.reload();
  await inject();
  await click('操作示范');
  await click('开始示范');
  await page.locator('#wrong').click();
  await click('暂停');
  await page.locator('input').click();
  await click('完成');
  await click('标记错误');
  await click('取消标错');
  await click('取消');
  await click('放弃并删除');
  await library.reload();
  await library.getByText('导出 JSON').waitFor({timeout:4000});
  assert.equal(await library.getByText('导出 JSON').count(),1);
  library.once('dialog',dialog=>dialog.accept());
  await library.getByText('删除').click();
  await library.getByText('暂无已保存的示范。').waitFor({timeout:4000});
});
