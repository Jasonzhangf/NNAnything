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

export const triggers=changes.map(([key,from,to,reason,change=''])=>({
  source:'status-change',key,split:'dev',lesson:'T02',reason,
  whenAppears:{from:'Pending',to:'Ready'},
  conditions:[{id:'continue',kind:'click_target',expectedValue:'Continue'},
    {id:'proof',kind:'reach_text',expectedValue:'Finished'}],
  body:`<article aria-busy="true"><div id="marker" role="status">${from}</div>
    <button id="action" onclick="proof.textContent+='Finished'">Continue</button>
    <div id="proof"></div></article><article><div role="status" id="other">Pending</div></article>
    <div hidden id="cover" style="position:fixed;top:26px;left:8px;width:100px;height:22px;background:white"></div>
    <p hidden id="notice">访问异常</p>
    <script>window.publish=()=>{marker.textContent='${to}';${change};markerScope.removeAttribute('aria-busy')};
    const markerScope=marker.parentElement;</script>`
}));
