// One authored family. All variations stay in dev, including the passing case.
const changes=[
  ['rise','Pending','Ready','GOAL_ACHIEVED'],
  ['unchanged','Pending','Pending','EDGE_NOT_OBSERVED'],
  ['initial','Ready','Ready','EDGE_NOT_OBSERVED'],
  ['fall','Ready','Pending','EDGE_NOT_OBSERVED'],
  ['elsewhere','Pending','Pending','EDGE_NOT_OBSERVED',"other.textContent='Ready'"],
  ['missing','Pending','Ready','EDGE_UNKNOWN','marker.remove()'],
  ['replaced','Pending','Ready','EDGE_UNKNOWN','marker.replaceWith(marker.cloneNode(true))'],
  ['covered','Pending','Ready','EDGE_TARGET_UNAVAILABLE',"cover.hidden=false"],
  ['risk','Pending','Ready','RISK_CONTROL_DETECTED',"notice.hidden=false"],
  ['withdrawn','Pending','Ready','EDGE_EXPIRED',"action.onmouseenter=()=>marker.textContent='Pending'"],
  ['preexisting','Pending','Ready','EDGE_PROOF_PREEXISTING',"proof.textContent='Finished'"],
  ['no-proof','Pending','Ready','EDGE_POSTCONDITION_MISSING',"action.onclick=()=>action.textContent='Sent'"]
];

const family={source:'status-change',split:'dev',enabled:true,
  conditions:[{id:'continue',kind:'click_target',expectedValue:'Continue'},
    {id:'proof',kind:'reach_text',expectedValue:'Finished'}]};

function page(from,to,change='',busy=true,setup='') {
  return `<article aria-busy="${busy}"><div id="marker" role="status">${from}</div>
    <button id="action" onclick="proof.textContent+='Finished'">Continue</button>
    <div id="proof"></div></article><article><div role="status" id="other">Pending</div></article>
    <div hidden id="cover" style="position:fixed;top:26px;left:8px;width:100px;height:22px;background:white"></div>
    <p hidden id="notice">访问异常</p>
    <script>window.publish=()=>{marker.textContent='${to}';${change};markerScope.removeAttribute('aria-busy')};
    const markerScope=marker.parentElement;${setup}</script>`;
}

const transition={from:'Pending',to:'Ready'};
export const triggers=changes.map(([key,from,to,reason,change])=>({
  ...family,key,lesson:'T02',reason,whenAppears:transition,
  firstOp:from===transition.to?'STOP_UNACHIEVABLE':'WAIT_VISUAL_SETTLE',
  body:page(from,to,change)
}));

const ready=page('Ready','Ready','',false);
const loading=page('Pending','Ready');
const current=setup=>page('Ready','Ready','',false,setup);
// The fixture publishes page changes independently of any browser action.
const recoveryRows=[
  ['multi-split','notice.hidden=true;marker.textContent="Workspace"','RISK_CONTROL_UNCONFIRMED',
    'marker.innerHTML="<span>Work</span><span>space</span>".repeat(2)'],
  ['visibility-change','notice.hidden=true;marker.textContent="Workspace";window.advance=()=>setInterval(()=>document.dispatchEvent(new Event("visibilitychange")),180)','RISK_CONTROL_UNCONFIRMED'],
  ['split','notice.hidden=true;marker.textContent="Workspace"','RISK_CONTROL_UNCONFIRMED',
    'marker.innerHTML="<span>Work</span><span>space</span>"'],
  ['unstable','notice.hidden=true;marker.textContent="Workspace";window.advance=()=>setInterval(()=>{notice.hidden=false;notice.hidden=true},180)','RISK_CONTROL_UNCONFIRMED'],
  ['checking','notice.hidden=true;marker.textContent="Workspace"','RISK_CONTROL_CLEARED','notice.textContent="Checking your browser..."'],
  ['duplicate','notice.hidden=true;marker.textContent="Workspace";other.textContent="Workspace"','RISK_CONTROL_UNCONFIRMED'],
  ['success-only','notice.textContent="验证成功"','RISK_CONTROL_UNCONFIRMED'],
  ['automatic','notice.hidden=true;marker.textContent="Workspace"','RISK_CONTROL_CLEARED'],
  ['later','window.advance=()=>{notice.hidden=true;marker.textContent="Workspace"}','RISK_CONTROL_CLEARED'],
  ['persistent','marker.textContent="Workspace"','RISK_CONTROL_DETECTED'],
  ['blank','notice.hidden=true','RISK_CONTROL_UNCONFIRMED'],
  ['hidden','notice.hidden=true;marker.hidden=true;marker.textContent="Workspace"','RISK_CONTROL_UNCONFIRMED'],
  ['preexisting','notice.hidden=true','RISK_CONTROL_UNCONFIRMED','marker.textContent="Workspace"'],
  ['returned','notice.hidden=true;marker.textContent="Workspace";window.advance=()=>notice.hidden=false','RISK_CONTROL_DETECTED'],
  ['busy','notice.hidden=true;marker.textContent="Workspace";markerScope.setAttribute("aria-busy","true")','RISK_CONTROL_UNCONFIRMED']
];
export const recoveryCases=recoveryRows.map(([key,change,reason,setup=''])=>({
  ...family,key,reason,lesson:'T19',firstOp:'PAUSE_NEEDS_HUMAN',
  riskRecovery:{anchor:'Workspace',timeoutMs:1500},
  body:current(`notice.hidden=false;${setup};window.publish=()=>{${change}}`)
}));
const load={status:'load',equals:'Ready'},locked={status:'lock',equals:'Locked'};
const pendingLoad={status:'load',equals:'Pending'};
const and=(...args)=>({op:'AND',args}),or=(...args)=>({op:'OR',args});
const not=arg=>({op:'NOT',args:[arg]});
const allowed=and(load,not(locked));
const prop=(property,equals=true)=>({element:'Option',property,equals});
const check=prop('checked');
const relationRows=[
  ['first','Alpha','GOAL_ACHIEVED'],
  ['second','Beta','GOAL_ACHIEVED'],
  ['reordered','Beta','GOAL_ACHIEVED','alpha.before(beta)'],
  ['missing','Absent','EDGE_UNKNOWN'],
  ['hidden','Beta','EDGE_UNKNOWN','titleB.hidden=true'],
  ['ambiguous','Beta','EDGE_UNKNOWN','titleA.setAttribute("aria-label","Beta")'],
  ['two-buttons','Beta','EDGE_UNKNOWN','goB.after(goB.cloneNode(true))'],
  ['no-button','Beta','EDGE_UNKNOWN','goB.remove()'],
  ['other-card','Beta','EDGE_UNKNOWN','optionB.remove()'],
  ['unchecked','Beta','STATUS_NOT_MATCHED','optionB.checked=false'],
  ['changed-owner','Beta','EDGE_EXPIRED','goB.onmouseenter=()=>alpha.prepend(titleB)'],
  ['new-anchor','Beta','EDGE_EXPIRED','goB.onmouseenter=()=>titleB.replaceWith(titleB.cloneNode(true))'],
  ['risk','Beta','RISK_CONTROL_DETECTED','notice.hidden=false'],
  ['legacy',null,'EDGE_UNKNOWN']
];
export const relationCases=relationRows.map(([key,anchor,reason,setup=''])=>({
  ...family,key,reason,lesson:'T07',expectedOwner:anchor,
  targetCount:key==='no-button'?1:key==='two-buttons'?3:2,
  statusCondition:{mode:'IF',expr:check,...(anchor?{relation:{kind:'sameOwner',anchor}}:{})},
  expectedFacts:[{name:'Option',property:'checked',value:true}],
  firstOp:reason==='RISK_CONTROL_DETECTED'?'PAUSE_NEEDS_HUMAN':
    ['GOAL_ACHIEVED','EDGE_EXPIRED'].includes(reason)?'MOUSE_CLICK_AT':'STOP_UNACHIEVABLE',
  body:`<article id="alpha"><h2 id="titleA" aria-label="Alpha">Alpha</h2>
      <input type="checkbox" aria-label="Option" checked>
      <button onclick="proof.textContent='Alpha done'">Continue</button></article>
    <article id="beta"><h2 id="titleB" aria-label="Beta">Beta</h2>
      <input id="optionB" type="checkbox" aria-label="Option" checked>
      <button id="goB" onclick="proof.textContent='Beta done'">Continue</button></article>
    <p id="notice" hidden>访问异常</p><p id="proof"></p>
    <script>window.publish=()=>{};${setup}</script>`,
  conditions:[family.conditions[0],{...family.conditions[1],expectedValue:(anchor??'Beta')+' done'}]
}));
const propertyRows=[
  ['pressed',prop('pressed'),'GOAL_ACHIEVED',
    'option.outerHTML=\'<button aria-label="Option" aria-pressed="true">Pin</button>\'',{pressed:true}],
  ['pressed-mixed',not(prop('pressed')),'EDGE_UNKNOWN',
    'option.outerHTML=\'<button aria-label="Option" aria-pressed="mixed">Pin</button>\''],
  ['wrong-control',prop('pressed'),'EDGE_UNKNOWN','option.setAttribute("aria-pressed","true")'],
  ['focused',prop('focused'),'GOAL_ACHIEVED','option.focus()',{focused:true}],
  ['blurred',prop('focused'),'EDGE_EXPIRED','option.focus();action.onmouseenter=()=>option.blur()'],
  ['self',{element:'Continue',property:'expanded',equals:false},'EDGE_UNKNOWN',
    'action.setAttribute("aria-label","Continue");action.setAttribute("aria-expanded","false")'],
  ['mixed-conflict',or(load,check),'EDGE_UNKNOWN','option.indeterminate=true;option.setAttribute("aria-checked","false")'],
  ['conflict',or(load,check),'EDGE_UNKNOWN','option.setAttribute("aria-checked","false")'],
  ['aria-disabled',prop('enabled'),'STATUS_NOT_MATCHED','group.setAttribute("aria-disabled","true")'],
  ['covered',not(prop('visible')),'EDGE_UNKNOWN','option.style.visibility="hidden"'],
  ['visible',prop('visible'),'GOAL_ACHIEVED','',{visible:true}],
  ['hidden',not(prop('visible')),'EDGE_UNKNOWN','option.hidden=true'],
  ['elsewhere',check,'EDGE_UNKNOWN','option.remove()'],
  ['checked',check,'GOAL_ACHIEVED','',{checked:true}],
  ['unchecked',prop('checked',false),'GOAL_ACHIEVED','option.checked=false',{checked:false}],
  ['mixed',not(check),'EDGE_UNKNOWN','option.indeterminate=true'],
  ['enabled',and(prop('enabled'),check,load),'GOAL_ACHIEVED','',{enabled:true,checked:true,status:'Ready'}],
  ['disabled',prop('enabled'),'STATUS_NOT_MATCHED','group.disabled=true'],
  ['selected',prop('selected'),'GOAL_ACHIEVED',
    'option.outerHTML=\'<button role="tab" aria-label="Option" aria-selected="true">First</button>\'',{selected:true}],
  ['expanded',prop('expanded',false),'GOAL_ACHIEVED',
    'option.outerHTML=\'<button aria-label="Option" aria-expanded="false">More</button>\'',{expanded:false}],
  ['unsupported',not(prop('expanded')),'EDGE_UNKNOWN',''],
  ['duplicate',check,'EDGE_UNKNOWN','option.after(option.cloneNode(true))'],
  ['revoked',check,'EDGE_EXPIRED','action.onmouseenter=()=>option.checked=false'],
  ['replaced',check,'EDGE_EXPIRED','action.onmouseenter=()=>option.replaceWith(option.cloneNode(true))'],
  ['risk',check,'RISK_CONTROL_DETECTED','notice.hidden=false']
];
export const propertyCases=propertyRows.map(([key,expr,reason,setup,readings])=>({
  ...family,key,reason,lesson:'T05',statusCondition:{mode:'IF',expr},
  expectedFacts:Object.entries(readings??{}).map(([property,value])=>
    property==='status'?{name:'load',value}:{name:'Option',property,value}),
  firstOp:reason==='RISK_CONTROL_DETECTED'?'PAUSE_NEEDS_HUMAN':
    ['GOAL_ACHIEVED','EDGE_EXPIRED'].includes(reason)?'MOUSE_CLICK_AT':'STOP_UNACHIEVABLE',
  body:current(`window.publish=()=>{};marker.setAttribute('aria-label','load');
    const group=document.createElement('fieldset');
    group.innerHTML='<input type="checkbox" aria-label="Option" checked>';
    const option=group.firstChild;marker.after(group);other.after(option.cloneNode(true));${setup}`)
}));
const missing='bolt.remove()';
// Independent expected readings for every case that can execute a click.
const openCard={load:'Ready',lock:'Open'};
const logicRows=[
  ['or-conflict',or(load,locked),'EDGE_UNKNOWN','bolt.after(bolt.cloneNode(true))'],
  ['exact-name',not({status:' lock ',equals:'Locked'}),'STATUS_NOT_MATCHED',
    "const spaced=other.cloneNode(true);spaced.removeAttribute('id');spaced.setAttribute('aria-label',' lock ');bolt.after(spaced)"],
  ['both',allowed,'GOAL_ACHIEVED','',openCard],
  ['false-unknown',and(pendingLoad,locked),'STATUS_NOT_MATCHED',missing],
  ['true-unknown',allowed,'EDGE_UNKNOWN',missing],
  ['either',or(load,locked),'GOAL_ACHIEVED',missing,{load:'Ready',lock:'unknown'}],
  ['neither',or(pendingLoad,locked),'STATUS_NOT_MATCHED'],
  ['unresolved',or(pendingLoad,locked),'EDGE_UNKNOWN',missing],
  ['inverse',not(locked),'GOAL_ACHIEVED','',{lock:'Open'}],
  ['missing',not(locked),'EDGE_UNKNOWN',missing],
  ['conflict',not(locked),'EDGE_UNKNOWN','bolt.after(bolt.cloneNode(true))'],
  ['hidden',allowed,'EDGE_UNKNOWN','bolt.hidden=true'],
  ['repeat',and(load,or(load,locked)),'GOAL_ACHIEVED','',openCard],
  ['risk',allowed,'RISK_CONTROL_DETECTED','notice.hidden=false'],
  ['withdrawn',allowed,'EDGE_EXPIRED',"action.onmouseenter=()=>bolt.textContent='Locked'"],
  ['replaced',allowed,'EDGE_EXPIRED','action.onmouseenter=()=>bolt.replaceWith(bolt.cloneNode(true))'],
  ['no-proof',allowed,'EDGE_POSTCONDITION_MISSING',"action.onclick=()=>action.textContent='Sent'",openCard]
];
export const logicCases=logicRows.map(([key,expr,reason,setup='',expectedFacts])=>({
  expectedFacts:Object.entries(expectedFacts??{}).map(([name,value])=>({name,value})),
  ...family,key,lesson:'T05',reason,statusCondition:{mode:'IF',expr},
  firstOp:reason==='RISK_CONTROL_DETECTED'?'PAUSE_NEEDS_HUMAN':
    ['GOAL_ACHIEVED','EDGE_POSTCONDITION_MISSING','EDGE_EXPIRED'].includes(reason)?'MOUSE_CLICK_AT':'STOP_UNACHIEVABLE',
  body:current(`window.publish=()=>{};
    marker.setAttribute('aria-label','load');
    other.setAttribute('aria-label','lock');other.textContent='Locked';
    const bolt=other.cloneNode();bolt.removeAttribute('id');bolt.textContent='Open';
    marker.after(bolt);${setup}`)
}));
const pairs=[
  ['ready-if','IF',ready,'GOAL_ACHIEVED','MOUSE_CLICK_AT'],
  ['ready-when','WHEN',ready,'EDGE_NOT_OBSERVED'],
  ['loading-if','IF',loading,'STATUS_NOT_MATCHED'],
  ['loading-when','WHEN',loading,'GOAL_ACHIEVED','WAIT_VISUAL_SETTLE'],
  ['different','IF',page('Not Ready','Not Ready','',false,"other.textContent='Ready'"),'STATUS_NOT_MATCHED'],
  ['busy','IF',page('Ready','Ready'),'EDGE_UNKNOWN'],
  ['hidden','IF',current('marker.hidden=true'),'EDGE_UNKNOWN'],
  ['ambiguous','IF',current('marker.after(marker.cloneNode(true))'),'EDGE_UNKNOWN'],
  ['disabled','IF',current('action.disabled=true'),'EDGE_TARGET_UNAVAILABLE','STOP_UNACHIEVABLE',false],
  ['risk','IF',current('notice.hidden=false'),'RISK_CONTROL_DETECTED','PAUSE_NEEDS_HUMAN'],
  ['withdrawn','IF',current("action.onmouseenter=()=>marker.textContent='Pending'"),'EDGE_EXPIRED','MOUSE_CLICK_AT'],
  ['preexisting','IF',current("proof.textContent='Finished'"),'EDGE_PROOF_PREEXISTING'],
  ['no-proof','IF',current("action.onclick=()=>action.textContent='Sent'"),'EDGE_POSTCONDITION_MISSING','MOUSE_CLICK_AT']
];
export const statusCases=pairs.map(([key,mode,body,reason,firstOp='STOP_UNACHIEVABLE',enabled=true])=>({
  ...family,key,body,reason,firstOp,enabled,lesson:mode==='IF'?'T05':'T02',
  statusCondition:mode==='IF'?{mode,to:transition.to}:{mode,...transition}
}));

const removed={mode:'WHEN',from:'Pending',event:'removed'};
const until={mode:'UNTIL',to:'Ready',maxWaits:2};
const pending=(change='',setup='')=>page('Pending','Pending',change,true,setup);
// Publish Working after snapshot 1. The next two snapshots are the driver
// recheck and the first post-wait frame. Publish Ready only after both.
const working=pending('',"window.publish=()=>marker.textContent='Working'");
const delayed=pending('',`window.publish=()=>marker.textContent='Working';
  window.advance=()=>{marker.textContent='Ready';markerScope.removeAttribute('aria-busy')}`);
const waitRows=[
  ['removed',removed,pending('marker.remove()'),'GOAL_ACHIEVED',1],
  ['hidden',removed,pending('marker.hidden=true'),'EDGE_UNKNOWN',1],
  ['offscreen',removed,pending("marker.style.transform='translateX(1200px)'"),'EDGE_UNKNOWN',1],
  ['occluded',removed,pending("cover.style.top='8px';cover.style.width='100%';cover.style.height='18px';cover.hidden=false"),'EDGE_UNKNOWN',1],
  ['replaced',removed,pending('marker.replaceWith(marker.cloneNode(true))'),'EDGE_UNKNOWN',1],
  ['hidden-replacement',removed,pending(`const copy=marker.cloneNode(true);
    copy.hidden=true;copy.setAttribute('role','status alert');marker.replaceWith(copy)`),'EDGE_UNKNOWN',1],
  ['reappeared',removed,pending('const old=marker;old.remove();action.onmouseenter=()=>markerScope.prepend(old)'),'EDGE_EXPIRED',1],
  ['absent',removed,pending('','marker.hidden=true'),'EDGE_UNKNOWN',0],
  ['unchanged',removed,pending(),'EDGE_NOT_OBSERVED',1],
  ['immediate',until,ready,'GOAL_ACHIEVED',0],
  ['later',until,delayed,'GOAL_ACHIEVED',2],
  ['short',{...until,maxWaits:1},delayed,'WAIT_LIMIT_REACHED',1],
  ['timeout',until,working,'WAIT_LIMIT_REACHED',2],
  ['idle',until,page('Pending','Pending','',false),'WAIT_SOURCE_MISSING',0],
  ['risk',until,pending('notice.hidden=false'),'RISK_CONTROL_DETECTED',1],
  ['rebound',until,page('Pending','Ready','marker.replaceWith(marker.cloneNode(true))'),'EDGE_UNKNOWN',1],
  ['unproven',until,current("action.onclick=()=>action.textContent='Sent'"),'EDGE_POSTCONDITION_MISSING',0]
];
export const waitCases=waitRows.map(([key,statusCondition,body,reason,waits])=>({
  ...family,key,statusCondition,body,reason,waits,lesson:statusCondition.event?'T03':'T18',
  firstOp:waits?'WAIT_VISUAL_SETTLE':reason==='GOAL_ACHIEVED'||reason==='EDGE_POSTCONDITION_MISSING'?
    'MOUSE_CLICK_AT':'STOP_UNACHIEVABLE'
}));
