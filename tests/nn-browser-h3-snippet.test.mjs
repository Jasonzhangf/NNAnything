import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import test from 'node:test';
import {searchRoutes} from '../application/browser-runner/search-routes.mjs';

const {chromium}=createRequire(import.meta.url)(`${execFileSync('npm',['root','-g'],{encoding:'utf8'}).trim()}/playwright`);
// Run the actual serialized page callback, without starting the ego bridge.
const driver=readFileSync(new URL('../application/browser-runner/driver.mjs',import.meta.url),'utf8');
const callback=driver.split('const snapshot = await page.evaluate(')[1].split(', {goalSpec: goal, riskSource:')[0];
const observe=Function(`return (${callback})`)();

test('sealed foreground snippets',async t=>{
  const browser=await chromium.launch();
  t.after(()=>browser.close());
  async function rows(name,html){
    const [base,media,goalSpec]=searchRoutes.find(([,r])=>(r.engine??r.source)===name);
    const startUrl=`${base}?${media.param}=alpha`;
    const page=await browser.newPage();
    await page.route('**/*',r=>r.request().url()===startUrl ? r.fulfill({contentType:'text/html',body:`<!doctype html>${html}`}) : r.abort());
    await page.goto(startUrl);
    const frame=await page.evaluate(observe,{goalSpec,media,startUrl,prior:[],pageNumber:1,riskSource:'^never$'});
    await page.close();
    return frame.elements.filter(e=>e.itemKey).map(e=>JSON.parse(e.itemFieldsJson));
  }
  await t.test('strict: no title, adjacent card, covered or offscreen text',async()=>{
    const results=await rows('google',`<div id="search">
      <div><div><a href="https://example.org/a"><h3>Alpha</h3></a></div>
      <div hidden>hidden</div><div style="position:relative">covered<i style="position:absolute;inset:0;background:black"></i></div>
      <div style="position:absolute;top:4000px">outside</div><p>Hello   <b>world</b></p></div>
      <div><a href="https://example.org/b"><h3>Beta</h3></a></div></div>`);
    assert.deepEqual(results.map(r=>r.snippet),['Hello world',null]);
    assert.equal(results[0].snippetStatus,'observed');
    assert.equal(results[1].snippetStatus,'not_present_in_card');
  });
  await t.test('strict: a lone title does not own the adjacent module',async()=>{
    const [row]=await rows('google',`<div id="search"><div><a href="https://example.org/a"><h3>Alpha</h3></a></div><div>People also ask</div></div>`);
    assert.deepEqual([row.label,row.snippet,row.snippetStatus],['Alpha',null,'not_present_in_card']);
  });
  await t.test('loose: bounded snippet',async()=>{
    const [row]=await rows('google',`<main><div><a href="https://example.org/a"><h3>Alpha</h3></a><p style="overflow-wrap:anywhere">${'x'.repeat(360)}</p></div></main>`);
    assert.equal(row.matchTier,'loose');
    assert.equal(row.snippet,'x'.repeat(320));
  });
  await t.test('media unchanged',async()=>{
    const key='https://www.xiaohongshu.com/search_result/0123456789abcdef01234567';
    assert.deepEqual(await rows('xiaohongshu',`<section class="note-item"><a class="cover" href="${key}">cover</a><p class="title">Title</p>no summary</section>`),[{key,label:'Title',query:'alpha'}]);
  });
});
