import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {invoke,root} from '../playground/sandbox/invoke.mjs';
import {launchFixture} from '../playground/sandbox/offline.mjs';

const conditions=[{kind:'click_target',expectedValue:'Continue'},{kind:'reach_text',expectedValue:'Finished'}];
const rule={mode:'WHEN',anchor:'Selected',event:'appeared',timeoutMs:1800};
const button='<button id="action">Continue</button>';
const disabled='<button id="action" disabled>Continue</button>';
const insert='card.insertAdjacentHTML("beforeend",'+JSON.stringify(button)+')';
const ready='<span role="status">Ready</span>';
const publishReady='card.insertAdjacentHTML("beforeend",'+JSON.stringify(ready)+')';
const source={source:'Ready'};
const cases=[
  ['statusAppeared',button,publishReady,'GOAL_ACHIEVED',1,source],
  ['statusAppeared',disabled,publishReady+';setTimeout(()=>action.disabled=false,150)','GOAL_ACHIEVED',1,source],
  ['statusAppeared',button+ready,'','EDGE_NOT_OBSERVED',0,source],
  ['statusAppeared',button+'<span role="status" hidden>Ready</span>','','EDGE_UNKNOWN',0,source],
  ['statusAppeared',button,publishReady+';'+publishReady,'EDGE_UNKNOWN',0,source],
  ['statusAppeared',button,publishReady.replace('Ready','Not Ready'),'EDGE_UNKNOWN',0,source],
  ['statusAppeared',disabled,publishReady+';setTimeout(()=>{card.lastChild.remove();action.disabled=false},180)','EDGE_UNKNOWN',0,source],
  ['statusAppeared',button,publishReady+';notice.hidden=false','RISK_CONTROL_DETECTED',0,source],
  ['statusAppeared',button,publishReady.replace('card.','other.'),'TRIGGER_TIMEOUT',0,{...source,timeoutMs:400}],
  ['statusAppeared',button,publishReady+';action.replaceWith(action.cloneNode(true))','EDGE_UNKNOWN',0,source],
  ['statusAppeared',button,publishReady+';action.onmouseenter=()=>card.lastChild.remove()','EDGE_EXPIRED',0,source],
  ['statusAppeared',button,publishReady+';action.onmouseenter=()=>card.lastChild.replaceWith(card.lastChild.cloneNode(true))','EDGE_EXPIRED',0,source],
  ['statusAppeared',button,publishReady+';card.onclick=()=>other.textContent="Finished"','EDGE_POSTCONDITION_MISSING',1,source],
  ['appeared','',insert,'GOAL_ACHIEVED',1],
  ['enabled',disabled,'action.disabled=false','GOAL_ACHIEVED',1,{afterMs:280}],
  ['timer',button,'','GOAL_ACHIEVED',1,{afterMs:240}],
  ['appeared',button,'','EDGE_NOT_OBSERVED',0],
  ['enabled',button,'','EDGE_NOT_OBSERVED',0],
  ['enabled',disabled,'action.replaceWith(action.cloneNode(true))','EDGE_UNKNOWN',0],
  ['appeared','',insert+';'+insert,'EDGE_UNKNOWN',0],
  ['appeared','<button hidden>Continue</button>','','EDGE_UNKNOWN',0],
  ['appeared','','','TRIGGER_TIMEOUT',0,{timeoutMs:260}],
  ['appeared','',insert+';action.onmouseenter=()=>action.remove()','EDGE_EXPIRED',0],
  ['appeared','',insert+';notice.hidden=false','RISK_CONTROL_DETECTED',0],
  ['appeared','',insert+';proof.textContent="Finished"','EDGE_PROOF_PREEXISTING',0],
  ['enabled',disabled,'action.disabled=false;card.onclick=null','EDGE_POSTCONDITION_MISSING',1],
  ['appeared','',insert+';card.onclick=()=>other.textContent="Finished"','EDGE_POSTCONDITION_MISSING',1],
  ['appeared','',insert+';setTimeout(()=>action.disabled=false,25);card.onclick=()=>setTimeout(()=>proof.textContent="Finished",180)','GOAL_ACHIEVED',1],
  ['timer',button,'','TRIGGER_TIMEOUT',0,{afterMs:240,timeoutMs:250}],
  ['appeared','',insert+';card.onclick=()=>{const end=performance.now()+850;while(performance.now()<end){}proof.textContent="Finished"}','TRIGGER_TIMEOUT',1,{timeoutMs:720}],
];

test('invalid trigger windows are rejected before a driver session',()=>{
  for(const patch of [{timeoutMs:0},{timeoutMs:0.5},{timeoutMs:30001},{afterMs:-1},
    {event:'statusAppeared'},{event:'statusAppeared',source:' '},{source:'Ready'},
    {afterMs:1800},{event:'timer'},{anchor:''},{event:'arbitrary'},{unexpected:true}]){
    const goal={profileId:'isolated-time',url:'file:///unused',conditions,statusCondition:{...rule,...patch}};
    const r=spawnSync('dist/bin/nn-browser',['run','--goal',JSON.stringify(goal),'--model-path','/unused'],{encoding:'utf8'});
    assert.equal(JSON.parse(r.stdout||r.stderr).errorCode,'INVALID_GOAL_SPEC');
  }
});

test('bounded triggers require one observed transition and a fresh target',
  {skip:!process.env.NN_TEST_PLAYWRIGHT},async t=>{
  const server=await launchFixture();
  t.after(()=>server.close());
  const seed=Number(process.env.NN_TIMING_SEED??711);
  assert.ok(Number.isSafeInteger(seed));
  let state=seed;
  for(const [event,initial,change,reason,count,extra] of cases){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    const delay=35+state%110;
    const cwd=realpathSync(mkdtempSync(join(tmpdir(),'trigger-')));
    try{
      const file=join(cwd,'scene.html');
      writeFileSync(file,`<!doctype html><meta charset="utf-8">
        <article id="card" aria-label="Selected"><h2>Selected</h2>${initial}<h2 id="proof"></h2></article>
        <article><button onclick="proof.textContent='Wrong'">Continue</button><h2 id="other"></h2></article>
        <h2 id="press"></h2><h2 hidden id="notice">Verify you are human</h2>
        <script>
          let calls=0,start;
          document.onmousedown=e=>press.textContent='Pressed '+e.target.id+' '+(++calls)+' '+Math.floor(performance.now()-start);
          card.onclick=()=>proof.textContent='Finished';
          window.publish=()=>{start=performance.now();setTimeout(()=>{${change}},${delay})};
        </script>`);
      const goal={profileId:'isolated-time',url:pathToFileURL(file).href,conditions,
        statusCondition:{...rule,event,...extra}};
      const {evidence:r}=await invoke(cwd,'nn-browser',['run','--goal',JSON.stringify(goal),
        '--driver-path',join(root,'playground/sandbox/driver.mjs'),'--db-path',join(cwd,'db'),
        '--model-path',join(root,'dist/models/nn-browser-policy.nnbin')],
        {NN_FIXTURE_URL:goal.url,NN_FIXTURE_ENDPOINT:server.wsEndpoint(),NN_SAMPLE_PUBLISH:'1'});
      const info=JSON.stringify({event,seed,delay,reason,actual:r.stopReason,error:r.message});
      if(r.errorCode) t.diagnostic(readFileSync(join(cwd,'stderr'),'utf8').slice(-1200));
      else if(r.stopReason!==reason) t.diagnostic(readFileSync(join(cwd,'observations.jsonl'),'utf8').slice(-1500));
      assert.equal(r.stopReason,reason,info);
      const clicks=r.steps.filter(s=>s.op==='MOUSE_CLICK_AT' && s.actuationStatus==='executed');
      assert.equal(clicks.length,count,info);
      const db=new DatabaseSync(join(cwd,'db'),{readOnly:true});
      try {
        const last=db.prepare("SELECT visible_label FROM viewport_elements WHERE visible_label LIKE 'Pressed %' AND tag='h2' ORDER BY frame_id DESC LIMIT 1").get();
        assert.equal(Boolean(last),count===1,info);
        if(last){
          assert.match(last.visible_label,/^Pressed action 1 [0-9]+$/,info);
          const ms=Number(last.visible_label.split(' ').at(-1));
          const earliest=event==='statusAppeared' && initial===disabled ? delay+150 : extra?.afterMs??delay;
          assert.ok(ms>=earliest && ms<goal.statusCondition.timeoutMs,info);
          t.diagnostic(JSON.stringify({seed,event,delay,pressMs:ms}));
        }
      } finally {db.close();}
      if(reason==='GOAL_ACHIEVED') assert.equal(r.status,'Achieved',info);
      t.diagnostic(info);
    } finally {rmSync(cwd,{recursive:true,force:true});}
  }
});
