import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const base='playground/cli/evidence';
const input={goal:'change',scope:'application/browser-runner',language:'js',symbols:['searchRoutes','compile'],radius:2,maxLines:64};
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'nn-code-evidence-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function run(dir,request,entry=base+'/query.mjs'){
  const out=join(dir,'report');
  const p=spawnSync(process.execPath,[entry,'--out',out],{input:JSON.stringify(request),encoding:'utf8'});
  return {out,...p};
}
test('one goal emits a small index, separate witnessed ranges and no duplicate lines',t=>{
  const p=run(fixture(t),input);
  assert.equal(p.status,0,p.stderr);
  const index=JSON.parse(p.stdout);
  assert.deepEqual(index,JSON.parse(readFileSync(join(p.out,'index.json'))));
  assert.equal(index.status,'complete');
  assert.equal(index.queries.length,2);
  assert.ok(index.queries.every(q=>q.runId && q.status==='achieved'));
  const lines=new Set();
  for(const section of index.sections){
    const detail=JSON.parse(readFileSync(join(p.out,section.id+'.json')));
    assert.ok(!('lines' in section));
    assert.ok(detail.anchors.every(a=>a.receiptId && a.runId));
    detail.lines.forEach((text,i)=>{
      const n=i+section.start, key=section.file+':'+n;
      assert.equal(lines.has(key),false); lines.add(key);
      assert.equal(text,readFileSync(section.file,'utf8').split('\n')[n-1]);
    });
  }
  assert.ok(index.sections.some(s=>s.file.endsWith('/driver.mjs')));
  assert.ok(lines.size<=64);
});
test('partial results and budgets never imply completion',t=>{
  for(const extra of [{symbols:['compile','NoSuchSymbolZZZ']},{maxLines:1}]){
    const p=run(fixture(t),{...input,...extra});
    assert.equal(p.status,2,p.stderr);
    const index=JSON.parse(p.stdout);
    assert.equal(index.status,'incomplete');
    assert.ok(index.gaps.length);
    assert.ok(index.sections.length);
    assert.ok(index.sections[0].kinds.length);
    const positions=JSON.parse(readFileSync(join(p.out,index.positions)));
    assert.equal(positions.length,index.queries.reduce((n,q)=>n+q.count,0));
    assert.ok(index.lineCount<=(extra.maxLines??64));
  }
});
test('debug includes literal evidence but never certifies a runtime cause',t=>{
  const p=run(fixture(t),{...input,goal:'debug',literal:'INVALID_PAGE_TEMPLATE',symbols:['compile']});
  assert.equal(p.status,0,p.stderr);
  const index=JSON.parse(p.stdout);
  assert.deepEqual(index.queries.map(q=>q.op),['search','discover-verify','calls']);
  assert.equal(index.runtimeCause,'unknown');
  assert.ok(index.sections.some(s=>s.kinds.includes('call_edge')));
});
test('invalid scope and ambiguous plans create no report, editing the table changes the actual operations',t=>{
  const dir=fixture(t);
  const entry=join(dir,'query.mjs'),table=join(dir,'plans.json');
  copyFileSync(base+'/query.mjs',entry);
  for(const data of [undefined,'{']){
    if(data!==undefined) writeFileSync(table,data);
    const invalid=run(fixture(t),input,entry);
    assert.equal(invalid.status,4);
    assert.ok(!existsSync(invalid.out));
  }
  const plans=JSON.parse(readFileSync(base+'/plans.json'));
  const change=plans.find(x=>x.when.goal==='change');
  for(const ops of [[],['unknown'],['constructor']]){
    writeFileSync(table,JSON.stringify([{...change,plan:{ops}},...plans.filter(p=>p!==change)]));
    const p=run(fixture(t),input,entry);
    assert.equal(p.status,4);
    assert.match(p.stderr,/INVALID_PLAN/);
    assert.ok(!existsSync(p.out));
  }
  change.plan.ops.push('calls');
  writeFileSync(table,JSON.stringify(plans));
  const ok=run(dir,{...input,symbols:['compile']},entry);
  assert.equal(ok.status,0,ok.stderr);
  assert.ok(JSON.parse(ok.stdout).queries.some(q=>q.op==='calls'));
  plans.push(change);
  writeFileSync(table,JSON.stringify(plans));
  const conflict=run(fixture(t),input,entry);
  assert.match(conflict.stderr,/TABLE_RULE_AMBIGUOUS/);
  plans.pop();
  plans.push(plans.find(x=>x.when.stage==='result' && !x.when.gaps));
  writeFileSync(table,JSON.stringify(plans));
  const late=run(fixture(t),{...input,symbols:['compile']},entry);
  assert.match(late.stderr,/TABLE_RULE_AMBIGUOUS/);
  for(const p of [conflict,late,run(fixture(t),{...input,scope:'../'})]){
    assert.equal(p.status,4);assert.ok(!existsSync(p.out));
  }
});
