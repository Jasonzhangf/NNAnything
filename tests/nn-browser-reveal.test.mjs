import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
// Same convention as nn-browser-single-table: the built binary lives in dist/bin.
const bin=process.env.NN_BROWSER_BIN || resolve(ROOT,'dist/bin/nn-browser');
const playwright=process.env.NN_TEST_PLAYWRIGHT || process.env.NN_BROWSER_PLAYWRIGHT;
// A clean checkout without a built binary or Playwright must skip, never fail the baseline.
const skip=!existsSync(bin) ? 'build nn-browser first (npm run build)' :
  !playwright ? 'requires NN_TEST_PLAYWRIGHT' : false;
const env={...process.env,NN_BROWSER_BACKEND:'http-viewport',
  NN_BROWSER_PLAYWRIGHT:playwright,
  NN_BROWSER_DRIVER_PATH:resolve(ROOT,'application/browser-runner/driver.mjs')};
const modelArgs=env.NN_BROWSER_MODEL ? ['--model-path',env.NN_BROWSER_MODEL] : [];

for (const scenario of ['matching input','unrelated mutation','anchor and submit','moving reveal']) test(`collapsed search: ${scenario}`,{skip},async t=>{
  const moving=scenario==='moving reveal';
  const opens=!moving && scenario!=='unrelated mutation';
  const submit=scenario==='anchor and submit';
  const results=[];
  const dir=await mkdtemp(resolve(tmpdir(),'iso-reveal-'));
  t.after(()=>rm(dir,{recursive:true}));
  const server=createServer((req,res)=>{
    res.setHeader('Content-Type','text/html');
    if(req.url.startsWith('/results?')){
      results.push(req.url);
      return res.end('<main>Search results for loopback</main>');
    }
    if(moving) return res.end(`<a id="anchor" href="/search" aria-expanded="false"
      style="position:absolute;left:705px;top:11px;width:44px;height:44px"
      onclick="box.hidden=false;return false">Search</a><input hidden name="search" id="box">
      <script>addEventListener('pointermove',()=>anchor.style.left='653px',{once:true});
      addEventListener('pointerdown',e=>{if(box.hidden && !anchor.contains(e.target)) navigator.sendBeacon('/results?miss')})</script>`);
    if(submit) return res.end(`<nav><a href="/search" aria-expanded="false" onclick="this.parentElement.hidden=true;formBox.hidden=false;return false">Search</a>
      <a href="https://example.org/search">Search</a><a href="/login">Search</a></nav>
      <form hidden id="formBox" action="/results"><input aria-label="Search" name="search"><button>Search</button></form>`);
    res.end(`<button aria-expanded="false" aria-controls="box" onclick="${opens?'box.hidden=false;box.focus()':'document.title=\'changed\';document.body.append(\'other\')'}">Search</button>
      <button aria-expanded="false">Filter</button><button aria-expanded="false">Delete</button>
      <button aria-label="Log in" aria-expanded="false">Search</button>
      <input name="search" id="box" hidden>`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const goal={profileId:'iso-reveal',url:`http://127.0.0.1:${server.address().port}/`,maxSteps:submit?8:6,
    conditions:[{kind:'fill_slot',slotName:'search',expectedValue:'loopback'}]};
  if(submit) goal.conditions.push({kind:'click_target',expectedValue:'Search'});
  const {stdout}=await promisify(execFile)(bin,['run','--db-path',resolve(dir,'state.db'),
    ...modelArgs,'--goal',JSON.stringify(goal)],{env}).catch(err=>{
        if(err.code===3) return err;
        throw err;
      });
  const trace=await promisify(execFile)(bin,['trace','--db-path',resolve(dir,'state.db'),'--run-id',JSON.parse(stdout).runId]);
  const report=JSON.parse(trace.stdout);
  console.log(JSON.stringify({status:report.status,ledger:report.goalLedger,steps:report.steps}));
  assert.ok(report.steps.length,report.stopReason);
  const first=report.steps[0];
  assert.equal(first.op,'MOUSE_CLICK_AT');
  if(moving){
    assert.equal(first.actuationStatus,'refused_stale');
    assert.equal(first.refusalCode,'TARGET_STALE_AT_ACTUATION');
    assert.deepEqual(results,[]);
    const reveal=report.steps.find(s=>s.op==='MOUSE_CLICK_AT' && s.actuationStatus==='executed');
    assert.ok(reveal,'reveal click after refusal must execute');
    assert.equal(reveal.targetElemKey,first.targetElemKey);
    assert.equal(reveal.labelReason,'reveal_trigger_opened_slot');
    assert.ok(report.steps.some(s=>s.op==='KEY_TYPE_TEXT' && s.echoMatched));
    assert.equal(report.status,'Achieved');
    assert.deepEqual(results,[]);
    return;
  }
  assert.equal(first.legalCount,submit?1:2);
  assert.equal(first.noEffect,!opens);
  assert.equal(first.subProgress,opens);
  assert.equal(first.goalProgress,false);
  assert.equal(report.steps.filter(s=>s.op===first.op && s.targetElemKey===first.targetElemKey).length,1);
  assert.equal(report.goalLedger[0].currentCount,Number(opens));
  if(submit){
    const actions=report.steps.filter(s=>s.op!=='WAIT_VISUAL_SETTLE');
    assert.deepEqual(actions.map(s=>s.op),['MOUSE_CLICK_AT','MOUSE_CLICK_AT','KEY_TYPE_TEXT','MOUSE_CLICK_AT','STOP_ACHIEVED']);
    const [,focus,type,click]=actions;
    assert.equal(focus.goalProgress,false);
    assert.equal(focus.targetElemKey,type.targetElemKey);
    assert.equal(click.goalProgress,true);
    assert.notEqual(click.targetElemKey,focus.targetElemKey);
    assert.equal(report.goalLedger[1].evidence,`clicked_live_target:${click.targetElemKey}`);
    assert.deepEqual(results,['/results?search=loopback']);
  }
  if(opens){
    assert.equal(first.labelReason,'reveal_trigger_opened_slot');
    assert.ok(report.steps.some(s=>s.op==='KEY_TYPE_TEXT' && s.echoMatched));
    assert.equal(report.status,'Achieved');
  }
});
