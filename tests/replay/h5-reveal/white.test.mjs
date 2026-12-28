// Whitebox replay fixture for BUG-proj-cb4a27fd-0014: a reveal click must not
// be counted as click_target evidence. Red on ebb2d5d, green on the fix commit.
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

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const bin=process.env.NN_BROWSER_BIN || resolve(ROOT,'dist/bin/nn-browser');
const playwright=process.env.NN_TEST_PLAYWRIGHT || process.env.NN_BROWSER_PLAYWRIGHT;
const skip=!existsSync(bin) ? 'set NN_BROWSER_BIN to a built nn-browser' :
  !playwright ? 'requires NN_TEST_PLAYWRIGHT' : false;
const env={...process.env,NN_BROWSER_BACKEND:'http-viewport',
  NN_BROWSER_PLAYWRIGHT:playwright,
  NN_BROWSER_DRIVER_PATH:resolve(ROOT,'application/browser-runner/driver.mjs')};
const modelArgs=env.NN_BROWSER_MODEL ? ['--model-path',env.NN_BROWSER_MODEL] : [];

test('collapsed search: anchor and submit',{skip},async t=>{
  const results=[];
  const dir=await mkdtemp(resolve(tmpdir(),'iso-reveal-'));
  t.after(()=>rm(dir,{recursive:true}));
  const server=createServer((req,res)=>{
    res.setHeader('Content-Type','text/html');
    if(req.url.startsWith('/results?')){
      results.push(req.url);
      return res.end('<main>Search results for loopback</main>');
    }
    return res.end(`<nav><a href="/search" aria-expanded="false" onclick="this.parentElement.hidden=true;formBox.hidden=false;return false">Search</a>
      <a href="https://example.org/search">Search</a><a href="/login">Search</a></nav>
      <form hidden id="formBox" action="/results"><input aria-label="Search" name="search"><button>Search</button></form>`);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const goal={profileId:'iso-reveal',url:`http://127.0.0.1:${server.address().port}/`,maxSteps:8,
    conditions:[{kind:'fill_slot',slotName:'search',expectedValue:'loopback'},
      {kind:'click_target',expectedValue:'Search'}]};
  const {stdout}=await promisify(execFile)(bin,['run','--db-path',resolve(dir,'state.db'),
    ...modelArgs,'--goal',JSON.stringify(goal)],{env}).catch(err=>{
        if(err.code===3) return err;
        throw err;
      });
  const trace=await promisify(execFile)(bin,['trace','--db-path',resolve(dir,'state.db'),'--run-id',JSON.parse(stdout).runId]);
  const report=JSON.parse(trace.stdout);
  console.log(JSON.stringify({status:report.status,ledger:report.goalLedger,steps:report.steps}));
  assert.equal(report.steps[0].labelReason,'reveal_trigger_opened_slot');
  assert.equal(report.steps[0].goalProgress,false);
  assert.equal(report.steps[0].subProgress,true);
  assert.notEqual(report.goalLedger[1].evidence,`clicked_live_target:${report.steps[0].targetElemKey}`);
});
