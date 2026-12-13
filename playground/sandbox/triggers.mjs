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
