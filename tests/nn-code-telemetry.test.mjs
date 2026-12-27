import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync,execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const bin=process.env.NN_CODE_TEST_BIN ?? 'dist/bin/nn-code';
function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'nn-code-tlm-'));
 t.after(()=>rmSync(home,{recursive:true}));
 writeFileSync(join(home,'test.ts'),'export function needle() {}\n');
 const env={HOME:home,NN_NODE_HOME:join(home,'node'),NN_CALLER:'fixture',HA_TASK_ID:'test-task',NN_CODE_NO_AUTO_DAEMON:'1',PATH:process.env.PATH};
 const db=join(env.NN_NODE_HOME,'nn_code_state.sqlite3');
 function run(code,...args){const r=spawnSync(bin,args,{env,encoding:'utf8'});assert.equal(r.status,code,r.stdout+r.stderr);return JSON.parse(r.stdout)}
 const search=(code,...args)=>run(code,'search','--repo',home,'--scope','test.ts','--pattern','needle','--regex',...args);
 return {db,env,run,search};
}
test('explicit missing rg fails closed and records reason',t=>{
 const {env,search,db}=fixture(t);env.PATH='';env.NN_RG_BIN='/nonexistent/rg';
 assert.equal(search(4).reasonCode,'RG_BINARY_NOT_FOUND');
 assert.equal(execFileSync('sqlite3',[db,'select error_code,caller_task_id from episodes'],{encoding:'utf8'}).trim(),'RG_BINARY_NOT_FOUND|test-task');
});
test('summary is read-only, caller scoped and migration preserves rows',t=>{
 const {search,db,run}=fixture(t);
 run(4,'telemetry','summary');assert.ok(!existsSync(db));
 assert.equal(search(0).telemetry.status,'persisted');
 execFileSync('sqlite3',[db,['caller_app','caller_task_id','binary_version','model_source','error_code'].map(c=>`alter table episodes drop column ${c};`).join('')]);
 assert.equal(search(0,'--caller','cli').telemetry.callerApp,'cli');
 const summary=run(0,'telemetry','summary','--since-hours','24');console.log(JSON.stringify(summary));
 assert.deepEqual(summary.byCallerApp,{unknown:1,cli:1});assert.equal(run(0,'telemetry','summary','--caller','cli').totalRuns,1);
});
test('unwritable store preserves search',t=>{const {env,search}=fixture(t);env.NN_NODE_HOME=join(env.HOME,'test.ts');assert.equal(search(0).telemetry.status,'write_failed')});

test('literal search reports missing rg and invalid explicit policy without fallback',t=>{
 const {env,run,search}=fixture(t);
 env.NN_RG_BIN='/nonexistent/rg';
 assert.equal(run(4,'search','--repo',env.HOME,'--scope','test.ts','--pattern','needle').reasonCode,'RG_BINARY_NOT_FOUND');
 assert.equal(search(4,'--model','/nonexistent/policy.nnbin').reasonCode,'POLICY_MODEL_INVALID');
 const summary=run(0,'telemetry','summary');
 assert.equal(summary.totalRuns,2);
 assert.deepEqual(summary.topErrorCodes,[{code:'POLICY_MODEL_INVALID',count:1},{code:'RG_BINARY_NOT_FOUND',count:1}]);
});
