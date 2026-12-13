import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {scenes,expand} from './scenes.mjs';
import {cli} from './cli.mjs';
import {browser} from './browser.mjs';
import {replay} from './replay.mjs';

const [domain,out,file,...extra]=process.argv.slice(2);
const domains={
  cli:{run:cli,variants:['symbols','search','absent'],sources:scenes.cli},
  browser:{run:browser,variants:['ordinary','barrier'],sources:scenes.browser}
};
const splits=['train','dev','verification'];

async function generate() {
  const matrix=file==='--matrix';
  if(!out || extra.length || (domain==='replay'?!file || matrix:!Object.hasOwn(domains,domain) || (file && !matrix)))
    throw new Error('Usage: node playground/sandbox/generate.mjs cli|browser OUT [--matrix] or replay OUT CAPTURE.json');
  mkdirSync(out,{mode:0o700});
  const manifest={domain,matrix,counts:{},mismatches:[],failures:[],trainingApproved:false};
  const emit=(name,obj)=>writeFileSync(join(out,name),JSON.stringify(obj)+'\n',{flag:'a',mode:0o600});
  if(domain==='replay') {
    emit('quarantine.jsonl',await replay(file));
    manifest.counts.quarantine=1;
  } else {
    const sources=new Set();
    const {run,variants,sources:families}=domains[domain];
    for (const scene of families) {
      if(sources.has(scene.source) || !splits.includes(scene.split)) throw new Error('Invalid or repeated source');
      sources.add(scene.source);
    }
    if(splits.some(split=>!families.some(s=>s.split===split))) throw new Error('Incomplete public split');
    const cases=families.flatMap(family=>expand(domain,family,matrix));
    const keys=cases.map(c=>[c.source,c.key].filter(Boolean).join('/'));
    if(new Set(keys).size!==keys.length) throw new Error('Duplicate case key');
    for (const scene of cases) {
      for(const variant of variants) {
        const cwd=realpathSync(mkdtempSync(join(tmpdir(),'nn-sample-')));
        const {source,split}=scene;
        const id=[domain,source,scene.key,variant].filter(Boolean).join('/');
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
  }
  emit('manifest.json',manifest);
  console.log(JSON.stringify(manifest));
  if(manifest.failures.length) process.exitCode=1;
  else if(manifest.mismatches.length) process.exitCode=2;
}
await generate();
