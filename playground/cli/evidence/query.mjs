// Local consumer of the installed nn-code. The native process owns model inference.
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,realpathSync,statSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {resolve,join,relative,isAbsolute,sep} from 'node:path';
import {parseArgs} from 'node:util';

const root=realpathSync(process.cwd());
function check(ok,reason){
  if(!ok) throw Error(reason);
}
function invoke(file,args,input){
  const p=spawnSync(join(homedir(),file),args,{input,encoding:'utf8',timeout:120000,
    maxBuffer:32*1024*1024,env:{...process.env,NN_CODE_NO_AUTO_DAEMON:'1'}});
  if(p.error) throw p.error;
  check(p.status!==null,p.signal??'PROCESS_FAILED');
  return p;
}
function decide(rules,facts){
  const p=invoke('.cargo/bin/appsdk-table-engine',[],JSON.stringify({facts,rules}));
  check(p.status===0,p.stderr.trim()||'TABLE_FAILED');
  return JSON.parse(p.stdout);
}
function inside(base,path){
  const r=relative(base,path);
  return r!=='..' && !r.startsWith('..'+sep) && !isAbsolute(r);
}
function validate(q){
  check(q && typeof q==='object' && Object.keys(q).every(k=>
    ['goal','scope','language','symbols','literal','radius','maxLines'].includes(k))
    && typeof q.goal==='string' && typeof q.scope==='string' && q.scope.trim()
    && !isAbsolute(q.scope) && !q.scope.includes(',') && !q.scope.startsWith('-')
    && ['js','ts','python','rust','swift','cpp'].includes(q.language)
    && Array.isArray(q.symbols) && q.symbols.length>0 && q.symbols.length<=32
    && new Set(q.symbols).size===q.symbols.length
    && q.symbols.every(s=>typeof s==='string' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s))
    && (q.literal===undefined || (typeof q.literal==='string' && /^[a-zA-Z0-9_]+$/.test(q.literal)))
    && Number.isInteger(q.radius) && q.radius>=0 && q.radius<=100
    && Number.isInteger(q.maxLines) && q.maxLines>=1 && q.maxLines<=5000,'INVALID_REQUEST');
  const scope=resolve(root,q.scope);
  check(inside(root,scope) && realpathSync(scope)===scope,'INVALID_SCOPE');
  return scope;
}
const argumentsFor={
  search:q=>['--pattern',q.literal],
  'discover-verify':q=>['--symbol',q.symbols.join(',')],
  calls:q=>['--symbol',q.symbols.join(',')]
};
function query(q,op,out){
  const args=[op,'--repo',root,'--scope',q.scope,'--language',q.language,...argumentsFor[op](q),
    '--db-path',join(out,'evidence.db')];
  const p=invoke('.local/bin/nn-code',args);
  check([0,1,2].includes(p.status),p.stderr.trim()||p.stdout.slice(0,300)||'QUERY_FAILED');
  const r=JSON.parse(p.stdout);
  const rows=r.results??[r];
  const targets=op==='search'?[q.literal]:q.symbols;
  check(rows.length===targets.length && rows.every((x,i)=>x.runId &&
    (x.symbol??x.pattern)===targets[i]),'INCOMPLETE_NATIVE_RECEIPT');
  return rows.map(x=>({op,target:x.symbol??x.pattern,runId:x.runId,status:x.status,
    gaps:x.gaps??[],matches:x.verifiedMatches??x.matches??[]}));
}
function collect(q,scope,results,since){
  const files=new Map(),gaps=[],queries=[];
  for(const {matches,...row} of results){
    queries.push({...row,count:matches.length});
    if(row.status!=='achieved'||row.gaps.length||!matches.length)
      gaps.push({runId:row.runId,status:row.status,missing:row.gaps});
    for(const m of matches){
      const file=resolve(root,m.file);
      check(inside(scope,file) && realpathSync(file)===file,'OUTSIDE_SCOPE');
      if(!files.has(file)) files.set(file,[]);
      files.get(file).push({line:m.line,col:m.col,kind:m.kind??'literal',runId:row.runId,
        target:row.target,receiptId:m.receiptId??null});
    }
  }
  const details=[],positions=[];
  let remaining=q.maxLines;
  for(const [path,anchors] of files){
    const file=relative(root,path);
    const lines=readFileSync(path,'utf8').split(/\r?\n/);
    if(lines.at(-1)==='') lines.pop();
    check(statSync(path).ctimeMs<since,'SOURCE_CHANGED');
    for(const a of anchors.sort((a,b)=>a.line-b.line)){
      check(Number.isInteger(a.line) && lines[a.line-1]?.includes(a.target),'STALE_ANCHOR');
      const start=Math.max(1,a.line-q.radius),end=Math.min(lines.length,a.line+q.radius);
      const prev=details.at(-1);
      if(prev?.file===file && start<=prev.end+1){
        prev.end=Math.max(prev.end,end);
        prev.anchors.push(a);
      }else details.push({file,start,end,anchors:[a]});
    }
    for(const d of details.filter(x=>x.file===file)){
      for(const anchor of d.anchors) positions.push({file,...anchor});
      // A tiny budget must still show the first witnessed line, not only its prefix.
      const first=Math.max(d.start,d.anchors[0].line-remaining+1);
      if(remaining && first>d.start){
        gaps.push({file,omitted:[d.start,first-1]});
        d.start=first;
      }
      const last=Math.min(d.end,d.start+remaining-1);
      if(last<d.end) gaps.push({file,omitted:[last+1,d.end]});
      d.end=last;
      d.lines=lines.slice(d.start-1,last);
      d.anchors=d.anchors.filter(a=>a.line<=last);
      remaining-=d.lines.length;
    }
  }
  return {queries,gaps,positions,lineCount:q.maxLines-remaining,details:details.filter(d=>d.lines.length)};
}
function main(){
  const {values}=parseArgs({options:{out:{type:'string'}}});
  check(values.out?.trim(),'OUT_REQUIRED');
  const q=JSON.parse(readFileSync(0,'utf8'));
  const scope=validate(q);
  const rules=JSON.parse(readFileSync(new URL('plans.json',import.meta.url)));
  const plan=decide(rules,{stage:'plan',goal:q.goal,literal:q.literal!==undefined});
  check(Array.isArray(plan?.ops) && plan.ops.length>0 &&
    plan.ops.every(op=>typeof op==='string' && Object.hasOwn(argumentsFor,op)),'INVALID_PLAN');
  const destination=resolve(values.out);
  check(!existsSync(destination),'OUTPUT_EXISTS');
  const out=mkdtempSync(destination+'.work-');
  try{
    const result=build(q,scope,plan,out,rules);
    check(!existsSync(destination),'OUTPUT_EXISTS');
    renameSync(out,destination);
    console.log(JSON.stringify(result.index));
    process.exitCode=result.exit;
  } finally {
    rmSync(out,{recursive:true,force:true});
  }
}
function build(q,scope,plan,out,rules){
  const since=Date.now();
  const results=plan.ops.flatMap(op=>query(q,op,out));
  const {details,positions,...report}=collect(q,scope,results,since);
  const result=decide(rules,{stage:'result',gaps:report.gaps.length>0});
  check(['complete','incomplete'].includes(result?.status) && [0,2].includes(result.exit),'INVALID_RESULT_PLAN');
  const save=(name,obj)=>writeFileSync(join(out,name+'.json'),JSON.stringify(obj)+'\n',{flag:'wx',mode:0o600});
  const sections=details.map((d,i)=>{
    const id='E'+(i+1);
    save(id,d);
    return {id,file:d.file,start:d.start,end:d.end,kinds:[...new Set(d.anchors.map(a=>a.kind))],
      targets:[...new Set(d.anchors.map(a=>a.target))]};
  });
  save('positions',positions);
  const index={goal:q.goal,scope:q.scope,status:result.status,runtimeCause:'unknown',
    positions:'positions.json',...report,sections};
  save('index',index);
  return {index,exit:result.exit};
}
try{main()}catch(error){console.error(error.message);process.exitCode=4}
