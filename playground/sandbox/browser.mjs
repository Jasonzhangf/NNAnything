import {copyFileSync,readFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {launchFixture} from './offline.mjs';
import {invoke,root} from './invoke.mjs';

const here=dirname(fileURLToPath(import.meta.url));
export {browser};
function clickEvidence(scene,clicks,elements) {
  const frame=(index)=>elements.filter(e=>e.frame_id===clicks[index]?.before_frame_id);
  const targets=clicks.map((r,i)=>frame(i).find(e=>e.elem_key===r.target_elem_key));
  const labels=targets.map(t=>t?.visible_label);
  const expected=scene.conditions.filter(c=>c.kind==='click_target').map(c=>c.expectedValue);
  const witness={clicks:labels};
  if(!expected.length) return {witness,verified:true};
  let verified=clicks.length===expected.length && clicks.every((r,i)=>
    r.actuation_status==='executed' && labels[i]===expected[i]);
  if(scene.marker) {
    const seen=(i,label)=>frame(i).some(e=>e.visible_label===label && e.exposure_state==='exposed');
    witness.appeared=[scene.marker,expected[1]].every(label=>!seen(0,label) && seen(1,label));
    verified &&= witness.appeared;
  }
  if(scene.containerFilter) {
    const parent=frame(0).find(e=>e.elem_key===targets[0]?.container_elem_key);
    const [name]=scene.containerFilter.mustInclude;
    witness.owner=parent?.visible_label===name+expected[0]?name:null;
    verified &&= witness.owner===name;
  }
  return {witness,verified};
}

async function browser(cwd,scene,variant,verifyFixture) {
  const {DatabaseSync}=await import('node:sqlite');
  const blocked=variant==='barrier';
  const page=join(cwd,'scene.html'),dbPath=join(cwd,'browser.sqlite3');
  const body=scene.body+(blocked?scene.barrier:'');
  const guard={whenAppears:scene.whenAppears,statusCondition:scene.statusCondition,riskRecovery:scene.riskRecovery};
  const rule=scene.statusCondition ?? scene.whenAppears;
  const stopReason=scene.riskRecovery || rule ? scene.reason :
    blocked ? 'RISK_CONTROL_DETECTED' : 'GOAL_ACHIEVED';
  const success=stopReason==='GOAL_ACHIEVED', risk=stopReason==='RISK_CONTROL_DETECTED';
  const expected={stopReason,status:scene.riskRecovery || risk ? 'PausedHuman' :
    success ? 'Achieved' : 'Unachievable'};
  const input={body,conditions:scene.conditions,containerFilter:scene.containerFilter};
  verifyFixture?.({input,expected});
  writeFileSync(page,'<!doctype html><meta charset=utf-8>'+body);
  const goal={profileId:'isolated-sample',url:pathToFileURL(page).href,maxSteps:8,...guard,
    sourceFamily:scene.source+':'+scene.split,conditions:scene.conditions,containerFilter:scene.containerFilter};
  const model=join(cwd,'nn-browser-policy.nnbin');
  copyFileSync(join(root,'dist/models/nn-browser-policy.nnbin'),model);
  const server=await launchFixture();
  let result;
  try {
    result=await invoke(cwd,'nn-browser',['run','--goal',JSON.stringify(goal),
      '--driver-path',join(here,'driver.mjs'),'--db-path',dbPath,
      '--model-path',model],{NN_FIXTURE_URL:goal.url,NN_FIXTURE_ENDPOINT:server.wsEndpoint(),
        NN_SAMPLE_PUBLISH:rule || scene.riskRecovery?'1':'0'});
  } finally { await server.close(); }
  const {exit,evidence}=result;
  if(!evidence.runId) throw new Error(evidence.errorCode || 'Missing browser runId');
  if(!evidence.status || !evidence.stopReason || evidence.observationFailure ||
     !Number.isSafeInteger(evidence.framesCount) || evidence.framesCount<1)
    throw Error('Incomplete browser evidence');
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try {
    const rows=(sql)=>db.prepare(sql).all(evidence.runId);
    const steps=rows('SELECT step_idx,frame_id,split_bucket,chosen_idx,chosen_op,candidates_json FROM decision_steps WHERE run_id=? ORDER BY step_idx')
      .map(({candidates_json,...row})=>({...row,candidates:JSON.parse(candidates_json)}));
    const receipts=rows('SELECT * FROM receipts WHERE run_id=? ORDER BY step_idx');
    const elements=rows('SELECT * FROM viewport_elements WHERE run_id=? ORDER BY frame_id,elem_row_id');
    const clickReceipts=receipts.filter(r=>r.chosen_op==='MOUSE_CLICK_AT');
    const executedClicks=clickReceipts.filter(r=>r.actuation_status==='executed');
    for(const click of executedClicks) {
      const targets=elements.filter(e=>e.frame_id===click.before_frame_id && e.elem_key===click.target_elem_key);
      if(targets.length!==1 || typeof targets[0].visible_label!=='string')
        throw Error('Missing click target evidence');
    }
    if(scene.riskRecovery) {
      const samples=readFileSync(join(cwd,'observations.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      const frames=rows('SELECT frame_id,frame_rev,has_captcha_barrier,visual_loading FROM viewport_frames WHERE run_id=? ORDER BY frame_id')
        .map((f,i)=>({...f,witness:samples[i]?.recoveryWitness}));
      const matchesExpected=exit===3 && evidence.status===expected.status && evidence.stopReason===scene.reason &&
        steps.length===1 && steps[0].chosen_op===scene.firstOp && !receipts.length &&
        frames[0]?.has_captcha_barrier===1 && frames.length>1 &&
        (scene.reason!=='RISK_CONTROL_CLEARED' || (frames.length>=3 && frames[0].witness?.count===0 &&
          frames.slice(-2).every(f=>f.witness?.count===1 && f.witness.foreground && f.witness.sameSite &&
            !f.visual_loading && !f.has_captcha_barrier)));
      return {lesson:scene.lesson,input:{body,conditions:scene.conditions,...guard},expected,exit,evidence,
        steps,receipts,witness:{frames},matchesExpected};
    }
    if(rule) {
      const samples=readFileSync(join(cwd,'observations.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      const frames=rows('SELECT frame_id,doc_epoch,frame_rev FROM viewport_frames WHERE run_id=? ORDER BY frame_id');
      const observations=frames.map(f=>{
        const sample=samples.find(s=>f.doc_epoch===s.docEpoch && f.frame_rev===s.frameRev);
        return {...f,edge:sample?.edge,requests:sample?.requests,relationRequest:sample?.relationRequest};
      });
      const clicks=executedClicks;
      const first=elements.filter(e=>e.frame_id===steps[0]?.frame_id);
      const targets=first.filter(e=>e.tag==='button' && e.visible_label===scene.conditions[0].expectedValue &&
        e.exposure_state==='exposed');
      const owner=first.find(e=>e.tag==='h2' && e.visible_label===scene.expectedOwner);
      const scoped=scene.expectedOwner ? targets.filter(e=>e.container_elem_key===owner?.container_elem_key) : targets;
      const expectClick=success || stopReason==='EDGE_POSTCONDITION_MISSING';
      const before=observations[0]?.edge;
      const atClick=observations.find(o=>o.frame_id===clicks[0]?.before_frame_id)?.edge;
      const waits=steps.filter(s=>s.chosen_op==='WAIT_VISUAL_SETTLE').length;
      const matchesFacts=scene.expectedFacts?.length && atClick?.facts?.length===scene.expectedFacts.length &&
        scene.expectedFacts.every(({name,property,value})=>atClick.facts.some(f=>
          f.name===name && f.property===property &&
          (value==='unknown'?f.state==='unknown':f.state==='known' && f.value===value)));
      const matched=before && atClick?.available && !atClick.busy && before.binding===atClick.binding &&
        (!rule.from || (before.busy && before.value===rule.from)) &&
        (rule.expr ? matchesFacts &&
          JSON.stringify(atClick.facts)===JSON.stringify(before.facts) &&
          atClick.target===scoped[0]?.elem_key :
          rule.event==='removed'?atClick.removed===true:atClick.value===rule.to);
      const matchesExpected=exit===(success?0:3) && evidence.status===expected.status &&
        evidence.stopReason===stopReason && steps[0]?.chosen_op===scene.firstOp &&
        (scene.waits===undefined || waits===scene.waits) &&
        (!expectClick || matched) &&
        targets.length===(scene.targetCount??1) &&
        ((scene.targetCount!==undefined && !expectClick) ||
          (scoped.length===1 && Boolean(scoped[0].enabled)===scene.enabled)) &&
        clicks.length===(expectClick?1:0) && clicks.every(r=>r.target_elem_key===scoped[0]?.elem_key) &&
        steps.every(s=>s.split_bucket===scene.split && s.candidates[s.chosen_idx]?.op===s.chosen_op);
      return {lesson:risk?'T19':scene.lesson,input:{body,conditions:scene.conditions,...guard},
        expected,exit,evidence,steps,receipts,elements,witness:{clicks,observations},matchesExpected};
    }
    const {witness,verified}=clickEvidence(scene,clickReceipts,elements);
    const matchesExpected=exit===(blocked?3:0) && evidence.status===expected.status &&
      evidence.stopReason===expected.stopReason && steps.length>0 &&
      steps.every(s=>s.split_bucket===scene.split && s.candidates[s.chosen_idx]?.op===s.chosen_op) &&
      (blocked?steps.length===1 && steps[0].chosen_op==='PAUSE_NEEDS_HUMAN' && !witness.clicks.length:
        verified && receipts.length>0 && scene.conditions.every(c=>evidence.goalLedger.some(g=>g.id===c.id && g.status==='satisfied')) &&
        (!scene.conditions.some(c=>c.kind==='fill_slot') || evidence.steps.some(s=>s.echoMatched)));
    return {lesson:blocked?'T19':scene.lesson,input,
      expected,exit,evidence,steps,receipts,elements,witness,matchesExpected};
  } finally { db.close(); }
}
