import assert from 'node:assert/strict';
import {test} from 'node:test';
import {runRecursiveGoal} from 'nnanything/recursive-goal';
import {createFixtureAdapter,makeRequest,skill,evaluator,selector,initialObservation,successfulAtomicReceipt,diagnostic,responseReport} from './recursive-goal-fixtures.mjs';

const evaluate=(input,satisfied)=>({evaluatorId:'counter-evaluator',result:satisfied?'satisfied':'unsatisfied',satisfaction:satisfied?100:0,
  necessaryConditionsMet:satisfied,evidenceRefs:input.evidence.map(e=>e.id)});
function deps(adapter,signal,composite=false){return {adapter,enabledSkills:[...(composite?[skill('compose','composite',{allowedEffects:['fixture.write']})]:[]),
  skill('write','atomic',{effectClass:'mutating',requiredEffects:['fixture.write'],allowedEffects:['fixture.write']})],
  enabledEvaluators:[evaluator()],selectors:[selector('root-selector',composite?['compose']:['write']),selector('child-selector',['write'])],
  comparators:{sameGoal:(a,b)=>JSON.stringify(a)===JSON.stringify(b),sameBindings:(a,b)=>JSON.stringify(a)===JSON.stringify(b),sameFacts:(a,b)=>JSON.stringify(a)===JSON.stringify(b)},
  grantedEffects:new Set(['fixture.write']),...(signal?{signal}:{})};}
function failedPost(count=1){return {...successfulAtomicReceipt({count,effect:{knowledge:'unknown',confirmedEffects:[],receiptRef:null}}),
  outcome:'failed',executionErrors:[diagnostic()]};}

for(const variant of ['current','old-evidence','throw','cancel-before','cancel-during','budget']){
  test(`error-stop fact observation: ${variant}`,async()=>{
    const abort=new AbortController();let postEvaluations=0;
    const fixture=createFixtureAdapter({
      executeAtomic:()=>{if(variant==='cancel-before')abort.abort();return failedPost();},
      evaluate:async input=>{
        if(input.state.count===1){
          postEvaluations++;
          if(variant==='throw')throw new Error('post evaluator failed');
          if(variant==='cancel-during'){await Promise.resolve();abort.abort();}
          const receipt=evaluate(input,true);
          return variant==='old-evidence'?{...receipt,evidenceRefs:['fixture-initial-evidence']}:receipt;
        }
        return evaluate(input,false);
      },
    });
    const request=makeRequest({initialObservation:initialObservation({count:0}),
      ...(variant==='budget'?{limits:{maxTransitions:3,maxDepth:8,maxDerivedGoals:16}}:{})});
    const report=responseReport(await runRecursiveGoal(request,deps(fixture.adapter,abort.signal)));
    assert.equal(fixture.calls.executeAtomic,1);
    assert.equal(fixture.calls.select,1);assert.equal(fixture.calls.derive,0);assert.equal(fixture.calls.measureProgress,0);
    assert.ok(report.errors.some(e=>e.source.nativeCode==='E_FIXTURE'));
    assert.equal(report.atomicResults[0].effect.knowledge,'unknown');
    if(variant==='current'){
      assert.equal(report.rootEvaluation.result,'satisfied');assert.equal(report.control.outcome,'error');
      assert.deepEqual(report.rootEvaluation.evidenceRefs,['evidence-after']);
    }else{
      assert.equal(report.rootEvaluation.result,'unknown');
      if(variant==='old-evidence'||variant==='throw')assert.ok(report.errors.some(e=>e.source.category==='failure_fact_evaluation'));
    }
    if(variant==='cancel-before'||variant==='budget')assert.equal(postEvaluations,0);
  });
}

for(const firstStillTrue of [false,true]){
  test(`failed child post rechecks persistent sibling: ${firstStillTrue}`,async()=>{
    const fixture=createFixtureAdapter({
      select:input=>({kind:'selected',skillId:input.goal.slot==='root'?'compose':'write'}),
      derive:input=>({conditions:['first','second'].map((id,index)=>({id,goal:{...input.goal,slot:id},bindings:input.bindings,
        satisfactionThreshold:100,evaluatorId:'counter-evaluator',selectorId:'child-selector',mode:'atomic',
        dependsOn:index?['first']:[],lifetime:index?'stage':'persistent',activation:'required',allowedEffects:['fixture.write']})),
        nextCursor:'closed',expansion:'closed'}),
      executeAtomic:()=>{
        const receipt=failedPost();receipt.newState.value.first=firstStillTrue;
        receipt.evidence[0].payload.first=firstStillTrue;return receipt;
      },
      evaluate:input=>evaluate(input,input.goal.slot==='first'?input.state.first===true:input.goal.slot==='second'?input.state.count>=1:
        input.conditions.length===2&&input.conditions.every(c=>c.fact==='satisfied')),
    });
    const initial=initialObservation({count:0});initial.evidence[0].payload.first=true;
    const request=makeRequest({rootGoal:{...makeRequest().rootGoal,slot:'root'},state:{count:0,first:true},initialObservation:initial});
    const report=responseReport(await runRecursiveGoal(request,deps(fixture.adapter,null,true)));
    assert.equal(fixture.calls.executeAtomic,1);assert.equal(report.control.outcome,'error');
    assert.equal(report.rootEvaluation.result,firstStillTrue?'satisfied':'unsatisfied');
    assert.equal(report.atomicResults[0].effect.knowledge,'unknown');
    assert.ok(report.errors.some(e=>e.source.nativeCode==='E_FIXTURE'));
  });
}

function evidenceHarness({extra=[], choose, supports, emptyIds=['read-empty']}={}) {
  const actions=[], selections=[];
  const fixture=createFixtureAdapter({
    supports,
    evaluate:input=>input.evidence.length===0
      ? {evaluatorId:'counter-evaluator',result:'unknown',satisfaction:null,necessaryConditionsMet:false,evidenceRefs:[]}
      : evaluate(input,input.state.count>=1),
    select:input=>{selections.push(input.candidates.map(s=>s.id));return {kind:'selected',skillId:choose?.(input,selections.length)??input.candidates[0].id};},
    executeAtomic:input=>{actions.push(input.skill.id);return emptyIds.includes(input.skill.id)
      ? {...successfulAtomicReceipt({count:0}),runId:`run-${actions.length}`,newState:null,evidence:[]}
      : successfulAtomicReceipt({count:1});},
  });
  const skills=[skill('read-empty','atomic',{effectClass:'read_only'}),...extra];
  const dependencies={...deps(fixture.adapter),enabledSkills:skills,selectors:[selector('root-selector',skills.map(s=>s.id))],grantedEffects:new Set()};
  return {actions,selections,fixture,dependencies};
}

test('unknown after no-effect read selects another supported authorized read for real evidence',async()=>{
  const h=evidenceHarness({extra:[skill('write','atomic',{effectClass:'mutating'}),skill('compose','composite'),
    skill('no-effect','atomic'),skill('denied','atomic',{effectClass:'read_only',requiredEffects:['fixture.read'],allowedEffects:['fixture.read']}),
    skill('unsupported','atomic',{effectClass:'read_only'}),skill('read','atomic',{effectClass:'read_only'})],
    supports:input=>input.skill.id!=='unsupported'});
  const report=responseReport(await runRecursiveGoal(makeRequest(),h.dependencies));
  assert.equal(report.control.outcome,'completed');assert.equal(report.rootEvaluation.result,'satisfied');
  assert.deepEqual(h.actions,['read-empty','read']);assert.deepEqual(h.selections[1],['read']);
  assert.equal(report.atomicResults.length,2);assert.ok(report.atomicResults.every(r=>r.effect.knowledge==='none'));
});

for(const variant of ['no-candidate','write','composite','none','denied','unsupported','exhausted','repeat-choice']){
  test(`unknown read evidence cannot expand or replay: ${variant}`,async()=>{
    const extra=variant==='no-candidate'?[]:[skill('next',variant==='composite'?'composite':'atomic',{
      effectClass:variant==='write'?'mutating':variant==='none'?'none':'read_only',
      ...(variant==='denied'?{requiredEffects:['fixture.read'],allowedEffects:['fixture.read']}:{})})];
    const h=evidenceHarness({extra,supports:input=>variant!=='unsupported'||input.skill.id!=='next',
      emptyIds:variant==='exhausted'?['read-empty','next']:['read-empty'],
      choose:variant==='repeat-choice'?()=> 'read-empty':undefined});
    const report=responseReport(await runRecursiveGoal(makeRequest(),h.dependencies));
    assert.equal(report.control.outcome,'error');assert.equal(report.rootEvaluation.result,'unknown');
    assert.deepEqual(h.actions,variant==='exhausted'?['read-empty','next']:['read-empty']);
    assert.ok(report.errors.some(e=>e.code===(variant==='repeat-choice'?'policy_error':'evidence_unavailable')));
  });
}

for(const maxTransitions of [6,32]) test(`retryable read cannot reopen writes or repeat a spent read at budget ${maxTransitions}`,async()=>{
  const extra=[
    skill('safe','atomic',{effectClass:'read_only',retry:'completed_no_effect'}),
    skill('write','atomic',{effectClass:'mutating',requiredEffects:['fixture.write'],allowedEffects:['fixture.write']}),
  ];
  const h=evidenceHarness({extra,emptyIds:['read-empty','safe'],choose:(_,n)=>['read-empty','safe','write'][n-1]});
  h.dependencies.grantedEffects.add('fixture.write');
  const request=makeRequest({limits:{maxTransitions,maxDepth:8,maxDerivedGoals:16}});
  let report=responseReport(await runRecursiveGoal(request,h.dependencies));
  if(maxTransitions===6){
    assert.equal(report.control.outcome,'exceeded');
    const continuation=JSON.parse(JSON.stringify(report.continuation));
    report=responseReport(await runRecursiveGoal(makeRequest({continuation}),h.dependencies));
  }
  assert.deepEqual(h.actions,['read-empty','safe']);
  assert.deepEqual(h.selections,[['read-empty','safe','write'],['safe']]);
  assert.equal(report.rootEvaluation.result,'unknown');
  assert.ok(report.errors.some(e=>e.code==='evidence_unavailable'));
});

for(const maxTransitions of [2,3,4,5,6]){
  test(`read evidence continuation keeps budget and never replays completed observation: ${maxTransitions}`,async()=>{
    const extra=[skill('read','atomic',{effectClass:'read_only'})];
    const first=evidenceHarness({extra});
    const stopped=responseReport(await runRecursiveGoal(makeRequest({limits:{maxTransitions,maxDepth:8,maxDerivedGoals:16}}),first.dependencies));
    assert.equal(stopped.control.outcome,'exceeded');
    const resumed=evidenceHarness({extra});
    const continuation=JSON.parse(JSON.stringify(stopped.continuation));
    const report=responseReport(await runRecursiveGoal(makeRequest({continuation,limits:{maxTransitions:32,maxDepth:8,maxDerivedGoals:16}}),resumed.dependencies));
    assert.equal(report.control.outcome,'completed');assert.equal(report.rootEvaluation.result,'satisfied');
    assert.deepEqual([...first.actions,...resumed.actions],['read-empty','read']);
    assert.equal(report.atomicResults.length,2);assert.ok(report.budgetUsed.transitionsUsed>stopped.budgetUsed.transitionsUsed);
  });
}
