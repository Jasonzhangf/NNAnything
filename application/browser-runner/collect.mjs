// stdin: a Collect request. stdout: BrowserGoalSpec or the original native receipt.
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {searchRoutes} from './search-routes.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
// AppSDK Table Engine v1, routecodex ae45194cbfd7a55b6878e9078e9730a4e0630902.
const engine=resolve(homedir(),'.cargo/bin/appsdk-table-engine');
function check(condition,code){
  if(!condition) throw new Error(code);
}
function shape(obj,keys){
  return obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).every(k=>keys.includes(k));
}
const text=s=>typeof s==='string' && s.trim().length>0;
function compile(input,page){
  check(shape(input,['goal','source','query','count','fields','constraints','object']) &&
    text(input.goal) && text(input.source) && text(input.query) &&
    input.query===input.query.trim() && input.query.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(input.query) &&
    Number.isSafeInteger(input.count) && input.count>0 && input.count<=2147483647 &&
    (input.object===undefined || text(input.object)), 'INVALID_COLLECT_REQUEST');
  if(input.fields!==undefined) check(Array.isArray(input.fields) && input.fields.length &&
    input.fields.every(k=>['key','label','query'].includes(k)),'UNSUPPORTED_COLLECT_FIELDS');
  if(input.constraints!==undefined) check(shape(input.constraints,['deduplicate','stopOnRisk']) &&
    Object.values(input.constraints).every(v=>typeof v==='boolean'),'INVALID_COLLECT_CONSTRAINTS');

  const template=page===undefined?undefined:JSON.parse(readFileSync(page,'utf8'));
  const host=page===undefined?'':new URL(template?.url).hostname.replace(/\.+$/,'');
  const require={deduplicate:true,stopOnRisk:true};
  const formGuards={...require};
  const facts={goal:input.goal,source:input.source,hasPage:page!==undefined,object:input.object??null,
    query:input.query,count:input.count,...require,...input.constraints};
  for(const [, {readOnlyDomain}] of searchRoutes){
    if(!readOnlyDomain) continue;
    const key='hostIn:'+readOnlyDomain;
    facts[key]=host===readOnlyDomain || host.endsWith('.'+readOnlyDomain);
    formGuards[key]=false;
  }
  const rules=searchRoutes.flatMap(([base,{engine,source,param,fixed,object},spec])=>
    [null,object??'result'].map(kind=>({
      when:{goal:'collect',source:engine??source,object:kind,hasPage:false},
      require,plan:{op:'direct',base,param,fixed,spec}
    })));
  for(const object of [null,'result']) rules.push({
    when:{goal:'collect',source:'page',object,hasPage:true},require:formGuards,plan:{op:'form'}
  });
  const result=spawnSync(engine,[],{input:JSON.stringify({facts,rules}),encoding:'utf8'});
  if(result.error) throw result.error;
  check(result.status===0,result.stderr.trim()||'TABLE_ENGINE_FAILED');
  const plan=JSON.parse(result.stdout);
  return operations[plan.op](plan,input,template);
}

const operations={
  direct({base,param,fixed,spec},{query,count}){
    const url=new URL(base);
    url.searchParams.set(param,query);
    for(const [key,value] of Object.entries(fixed??{})) url.searchParams.set(key,value);
    return {...spec,url:url.href,conditions:[{id:'items',kind:'extract_items',targetCount:count}]};
  },
  form(_plan,{query,count},goal){
    check(shape(goal,['profileId','sourceFamily','url','maxSteps','searchResults','conditions']) &&
      goal.profileId==='iso-search' && Array.isArray(goal.conditions) && goal.conditions.length===3 &&
      (goal.sourceFamily===undefined || text(goal.sourceFamily)) &&
      Number.isInteger(goal.maxSteps) && goal.maxSteps>0 && goal.maxSteps<=480,'INVALID_PAGE_TEMPLATE');
    const url=new URL(goal.url);
    const [slot,button,items]=goal.conditions;
    const a=goal.searchResults;
    const keys=['slotName','submitId','queryParam','path','itemPathPrefix'];
    check(['http:','https:'].includes(url.protocol) && !url.username && !url.password &&
      shape(a,keys) && keys.every(k=>text(a[k])) && a.path.startsWith('/') && a.itemPathPrefix.startsWith('/') &&
      a.itemPathPrefix.endsWith('/') && a.itemPathPrefix!=='/' &&
      shape(slot,['id','kind','slotName','expectedValue']) && slot.kind==='fill_slot' && slot.slotName===a.slotName &&
      shape(button,['id','kind','expectedValue']) && button.kind==='click_target' &&
      button.id===a.submitId && text(button.expectedValue) &&
      shape(items,['id','kind','targetCount']) && items.kind==='extract_items' &&
      [slot,button,items].every(c=>text(c.id)) && new Set(goal.conditions.map(c=>c.id)).size===3,
      'INVALID_PAGE_TEMPLATE');
    slot.expectedValue=query;
    items.targetCount=count;
    return goal;
  }
};

try{
  const {values}=parseArgs({options:{page:{type:'string'},run:{type:'boolean'},'db-path':{type:'string'}}});
  const db=values['db-path'];
  check(values.run?text(db):db===undefined,'EXPECTED_RUN_WITH_DB_PATH');
  const spec=compile(JSON.parse(readFileSync(0,'utf8')),values.page);
  if(!values.run) console.log(JSON.stringify(spec));
  else{
    const child=spawnSync(resolve(root,'dist/bin/nn-browser'),['run','--db-path',db,
      '--model-path',resolve(root,'dist/models/nn-browser-policy.nnbin'),
      '--driver-path',resolve(root,'application/browser-runner/driver.mjs'),
      '--goal',JSON.stringify(spec)],{stdio:'inherit'});
    if(child.error) throw child.error;
    process.exitCode=child.status??1;
  }
}catch(error){
  console.error(error instanceof SyntaxError?'INVALID_JSON':error.message);
  process.exitCode=4;
}
