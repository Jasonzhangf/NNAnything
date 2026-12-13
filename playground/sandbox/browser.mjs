import {copyFileSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {launchFixture} from './offline.mjs';
import {invoke,root} from './invoke.mjs';

const here=dirname(fileURLToPath(import.meta.url));
export {browser};
async function browser(cwd,scene,variant) {
  const {DatabaseSync}=await import('node:sqlite');
  const blocked=variant==='barrier';
  const page=join(cwd,'scene.html'),dbPath=join(cwd,'browser.sqlite3');
  const body=scene.body+(blocked?scene.barrier:'');
  writeFileSync(page,'<!doctype html><meta charset=utf-8>'+body);
  const goal={profileId:'isolated-sample',url:pathToFileURL(page).href,maxSteps:8,
    sourceFamily:scene.source+':'+scene.split,conditions:scene.conditions,containerFilter:scene.containerFilter};
  const model=join(cwd,'nn-browser-policy.nnbin');
  copyFileSync(join(root,'dist/models/nn-browser-policy.nnbin'),model);
  const server=await launchFixture();
  let result;
  try {
    result=await invoke(cwd,'nn-browser',['run','--goal',JSON.stringify(goal),
      '--driver-path',join(here,'driver.mjs'),'--db-path',dbPath,
      '--model-path',model],{NN_FIXTURE_URL:goal.url,NN_FIXTURE_ENDPOINT:server.wsEndpoint()});
  } finally { await server.close(); }
  const {exit,evidence}=result;
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try {
    const rows=(sql)=>db.prepare(sql).all(evidence.runId);
    const steps=rows('SELECT step_idx,frame_id,split_bucket,chosen_idx,chosen_op,candidates_json FROM decision_steps WHERE run_id=? ORDER BY step_idx')
      .map(({candidates_json,...row})=>({...row,candidates:JSON.parse(candidates_json)}));
    const receipts=rows('SELECT * FROM receipts WHERE run_id=? ORDER BY step_idx');
    const elements=rows('SELECT * FROM viewport_elements WHERE run_id=? ORDER BY frame_id,elem_row_id');
    const expected=blocked?{status:'PausedHuman',stopReason:'RISK_CONTROL_DETECTED'}:
      {status:'Achieved',stopReason:'GOAL_ACHIEVED'};
    const matchesExpected=exit===(blocked?3:0) && evidence.status===expected.status &&
      evidence.stopReason===expected.stopReason && steps.length>0 &&
      steps.every(s=>s.split_bucket===scene.split && s.candidates[s.chosen_idx]?.op===s.chosen_op) &&
      (blocked?steps.length===1 && steps[0].chosen_op==='PAUSE_NEEDS_HUMAN':
        receipts.length>0 && scene.conditions.every(c=>evidence.goalLedger.some(g=>g.id===c.id && g.status==='satisfied')) &&
        (!scene.conditions.some(c=>c.kind==='fill_slot') || evidence.steps.some(s=>s.echoMatched)));
    return {lesson:blocked?'T19':scene.lesson,input:{body,conditions:scene.conditions,containerFilter:scene.containerFilter},
      expected,exit,evidence,steps,receipts,elements,matchesExpected};
  } finally { db.close(); }
}
