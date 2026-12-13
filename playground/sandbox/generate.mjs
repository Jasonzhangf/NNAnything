import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {casesFor,caseId,suites} from './cases.mjs';
import {cli} from './cli.mjs';
import {browser} from './browser.mjs';
import {replay} from './replay.mjs';
import {measure,measurementContract} from './measurement.mjs';

const [domain,out,file,...extra]=process.argv.slice(2);
const domains={cli,browser};
const splits=['train','dev','verification'];

async function generate() {
  const matrix=file==='--matrix';
  const trigger=domain==='browser' && Object.hasOwn(suites,file);
  if(!out || extra.length || (domain==='replay'?!file || matrix:!Object.hasOwn(domains,domain) || (file && !matrix && !trigger)))
    throw new Error('Usage: node playground/sandbox/generate.mjs cli|browser OUT [--matrix] or browser OUT '+Object.keys(suites).join('|')+' or replay OUT CAPTURE.json');
  mkdirSync(out,{mode:0o700});
  const manifest={domain,matrix,trigger,counts:{},mismatches:[],failures:[],trainingApproved:false};
  const emit=(name,obj)=>writeFileSync(join(out,name),JSON.stringify(obj)+'\n',{flag:'a',mode:0o600});
  if(domain==='replay') {
    emit('quarantine.jsonl',await replay(file));
    manifest.counts.quarantine=1;
  } else {
    const run=domains[domain];
    if(trigger)manifest.suite=file;
    const {cases,variants}=casesFor(domain,matrix,manifest.suite);
    const required=trigger?['dev']:splits;
    const owners=new Map();
    for(const {source,split} of cases) {
      if(!source || !required.includes(split) || (owners.has(source) && owners.get(source)!==split))
        throw new Error('Invalid source or cross-split derivation');
      owners.set(source,split);
    }
    if(required.some(split=>!cases.some(s=>s.split===split))) throw new Error('Incomplete public split');
    const keys=cases.map(c=>[c.source,c.key].filter(Boolean).join('/'));
    if(new Set(keys).size!==keys.length) throw new Error('Duplicate case key');
    const bySplit=Object.fromEntries(required.map(split=>[split,{
      planned:cases.filter(c=>c.split===split).length*variants.length,pass:0,mismatch:0,unknown:0
    }]));
    const evaluation=manifest.evaluation={contract:measurementContract,bySplit,runs:[]};
    for (const scene of cases) {
      for(const variant of variants) {
        const cwd=realpathSync(mkdtempSync(join(tmpdir(),'nn-sample-')));
        const {source,split}=scene;
        const id=caseId(domain,scene,variant);
        const started=performance.now();
        let metric;
        try {
          const sample=await run(cwd,scene,variant);
          const elapsedMs=performance.now()-started;
          const counts=measure(domain,cwd,sample);
          emit(split+'.jsonl',{id,domain,source,split,status:'rule_proposed',...sample});
          manifest.counts[split]=(manifest.counts[split]??0)+1;
          if(!sample.matchesExpected) manifest.mismatches.push(id);
          metric={runId:sample.evidence.runId,status:sample.evidence.status,
            outcome:sample.matchesExpected?'pass':'mismatch',elapsedMs,...counts};
        } catch (err) {
          metric={runId:null,status:null,outcome:'unknown',elapsedMs:performance.now()-started,
            operationCount:null,decisionCount:null};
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
        bySplit[split][metric.outcome]++;
        evaluation.runs.push({id,split,...metric});
      }
    }
  }
  emit('manifest.json',manifest);
  console.log(JSON.stringify(manifest));
  if(manifest.failures.length) process.exitCode=1;
  else if(manifest.mismatches.length) process.exitCode=2;
}
await generate();
