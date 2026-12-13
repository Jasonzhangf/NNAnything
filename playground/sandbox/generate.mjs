import {execFile} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {launchFixture} from './offline.mjs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {scenes} from './scenes.mjs';
import {replay} from './replay.mjs';

const here=dirname(fileURLToPath(import.meta.url));
const root=resolve(here,'../..');
const [domain,out,file,...extra]=process.argv.slice(2);
const variants={cli:['symbols','search','absent'],browser:['ordinary','barrier']};
const splits=['train','dev','verification'];

async function invoke(cwd,name,args,env={}) {
  const {error,stdout,stderr}=await new Promise(done=>execFile(join(root,'dist/bin',name),args,
    {cwd,encoding:'utf8',timeout:45000,
    env:{PATH:process.env.PATH,HOME:cwd,NN_TEST_PLAYWRIGHT:process.env.NN_TEST_PLAYWRIGHT,
      NN_CODE_NO_AUTO_DAEMON:'1',NN_BROWSER_BACKEND:'http-viewport',...env}},
    (error,stdout,stderr)=>done({error,stdout,stderr})));
  writeFileSync(join(cwd,'stdout'),stdout);
  writeFileSync(join(cwd,'stderr'),stderr);
  if(error?.killed) throw new Error(name+' timeout');
  if(error && !Number.isInteger(error.code)) throw error;
  if(!stdout.trim()) throw new Error(name+' empty response');
  return {exit:error?.code ?? 0,evidence:JSON.parse(stdout)};
}

async function cli(cwd,scene,variant) {
  const repo=join(cwd,'repo'),path=join(repo,scene.file);
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,scene.code);
  const symbols=variant==='symbols', absent=variant==='absent';
  const query=absent?scene.missing:scene.symbol;
  // Include an exact same-name decoy outside the requested scope.
  writeFileSync(join(repo,'outside.txt'),query);
  const args=symbols?['symbols','--language',scene.language,'--symbol',query]:['search','--pattern',query];
  const db=join(cwd,'cli.sqlite3');
  const {exit,evidence}=await invoke(cwd,'nn-code',[...args,'--scope','src','--repo',repo,'--db-path',db]);
  const hits=symbols?evidence.verifiedMatches:evidence.matches;
  const expected={status:absent?'not_found':'achieved',hits:absent?[]:[{file:scene.file,line:scene.line}]};
  const matchesExpected=exit===(absent?1:0) && evidence.status===expected.status && !!evidence.runId &&
    evidence.dbPath===db && evidence.gaps?.length===0 && hits?.length===expected.hits.length &&
    hits.every(h=>h.file===scene.file && h.line===scene.line && (!symbols || (h.kind==='declaration' && h.receiptId)));
  const input={command:args[0],scope:'src',query,language:scene.language,files:{[scene.file]:scene.code,'outside.txt':query}};
  return {input,expected,exit,evidence,matchesExpected};
}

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

async function generate() {
  if(!out || extra.length || (domain==='replay'?!file:!Object.hasOwn(variants,domain) || file))
    throw new Error('Usage: node playground/sandbox/generate.mjs cli|browser OUT or replay OUT CAPTURE.json');
  mkdirSync(out,{mode:0o700});
  const manifest={domain,counts:{},mismatches:[],failures:[],trainingApproved:false};
  const emit=(name,obj)=>writeFileSync(join(out,name),JSON.stringify(obj)+'\n',{flag:'a',mode:0o600});
  if(domain==='replay') {
    emit('quarantine.jsonl',await replay(file));
    manifest.counts.quarantine=1;
  } else {
    const sources=new Set();
    const run={cli,browser}[domain];
    for (const scene of scenes[domain]) {
      if(sources.has(scene.source) || !splits.includes(scene.split)) throw new Error('Invalid or repeated source');
      sources.add(scene.source);
      for(const variant of variants[domain]) {
        const cwd=realpathSync(mkdtempSync(join(tmpdir(),'nn-sample-')));
        const {source,split}=scene;
        const id=[domain,source,variant].join('/');
        try {
          const sample=await run(cwd,scene,variant);
          emit(split+'.jsonl',{id,domain,source,split,status:'rule_proposed',...sample});
          manifest.counts[split]=(manifest.counts[split]??0)+1;
          if(!sample.matchesExpected) manifest.mismatches.push(id);
        } catch (err) {
          const files=readdirSync(cwd);
          const raw=name=>files.includes(name)?readFileSync(join(cwd,name),'utf8'):null;
          const prefix='failed-'+manifest.failures.length+'-';
          emit('failures.jsonl',{id,source,split,error:err.message,stdout:raw('stdout'),stderr:raw('stderr'),
            driverPid:raw('driver.pid'),archivePrefix:prefix});
          for(const f of files.filter(f=>/^(cli|browser)\.sqlite3(?:-wal|-shm)?$/.test(f))) {
            try { copyFileSync(join(cwd,f),join(out,prefix+f)); }
            catch (error) { emit('archive-errors.jsonl',{id,file:f,error:error.message}); }
          }
          manifest.failures.push(id);
        } finally { rmSync(cwd,{recursive:true,force:true}); }
      }
    }
    if(splits.some(split=>!scenes[domain].some(s=>s.split===split))) throw new Error('Incomplete public split');
  }
  emit('manifest.json',manifest);
  console.log(JSON.stringify(manifest));
  if(manifest.failures.length) process.exitCode=1;
  else if(manifest.mismatches.length) process.exitCode=2;
}
await generate();
