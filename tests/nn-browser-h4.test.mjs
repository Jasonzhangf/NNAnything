import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import test from 'node:test';

const env={...process.env,NN_BROWSER_BACKEND:'http-viewport',
  NN_BROWSER_PLAYWRIGHT:process.env.NN_BROWSER_PLAYWRIGHT || '/opt/homebrew/lib/node_modules/playwright',
  NN_BROWSER_DRIVER_PATH:resolve('application/browser-runner/driver.mjs')};
const bin=env.NN_BROWSER_H3_CANDIDATE_BIN || resolve('dist/bin/nn-browser');
const pages={
  short:`<main><nav><p>noise</p></nav><h4>Title</h4><p>echo</p><p>echo</p><pre><code>if ok:\n  pass</code></pre><table><tr><td>Hello</td><td>World</td></tr></table><iframe sandbox srcdoc="opaque"></iframe><canvas></canvas></main>`,
  long:`<p>first</p><p style="margin-top:470px">second</p><p style="margin-top:420px">third</p><script>onscroll=()=>{onscroll=null;document.body.insertAdjacentHTML('afterbegin','<header>banner</header>')}</script>`,
  limit:`<p>${'abcd'.repeat(300)}</p>`,empty:'<nav><p>noise</p></nav>',
  login:'<p>Sign in to continue</p><input type=password>',captcha:'<p>Verify you are human</p>',payment:'<p>Subscribe to continue reading</p>'
};
test('H4 isolated Chrome read',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'h4-'));
  const server=createServer((req,res)=>{res.setHeader('content-type','text/html');res.end(pages[req.url.slice(1)] || '')});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.close();rmSync(dir,{recursive:true,force:true})});
  const url=`http://127.0.0.1:${server.address().port}/`;
  const run=(args,rc=0)=>new Promise(resolve=>execFile(bin,[...args,'--db-path',join(dir,'test.sqlite')],{env},(e,out,err)=>resolve([e?.code??0,out,err])))
    .then(([code,out,err])=>{assert.equal(code,rc,out+err);return JSON.parse(out)});
  const goal=url=>['run','--goal',JSON.stringify({goalKind:'page_read',profileId:'iso-search',url,conditions:[{id:'blocks',kind:'extract_items',targetCount:60}]})];
  const fields=r=>r.items.map(i=>JSON.parse(i.fieldsJson));
  await t.test('bottom and structures',async()=>{
    const r=await run(['read','--url',url+'short']);
    assert.equal(r.stopReason,'PAGE_BOTTOM_REACHED');assert.equal(r.goalLedger[0].status,'satisfied_at_bottom');
    assert.deepEqual(fields(r).map(b=>b.blockKind),['heading','paragraph','paragraph','code','table']);
    assert.equal(fields(r)[3].text,'if ok:\n  pass');assert.match(fields(r)[4].text,/Hello\s+World/);
    assert.deepEqual(r.unassessedRegions.map(x=>x.kind).sort(),['canvas','iframe']);
  });
  await t.test('scroll overlap',async()=>assert.deepEqual(fields(await run(goal(url+'long'))).map(b=>b.text),['first','second','third']));
  await t.test('character budget',async()=>assert.equal(fields(await run(['read','--url',url+'limit','--max-chars','77']))[0].text.length,77));
  for(const name of ['login','captcha','payment']) await t.test(name,async()=>assert.equal((await run(goal(url+name),3)).status,'PausedHuman'));
  await t.test('empty',async()=>assert.equal((await run(goal(url+'empty'),3)).stopReason,'EMPTY_CONTENT'));
  for(const unsafe of ['file:///etc/hosts','data:text/html,hi','javascript:alert(1)','https://u:p@example.org']) await t.test(unsafe,async()=>assert.equal((await run(goal(unsafe),1)).ok,false));
});
