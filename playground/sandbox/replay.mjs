import {readFileSync} from 'node:fs';
import {offlinePage} from './offline.mjs';

// Project only numeric geometry. Capture labels, identifiers, URLs and scripts never
// reach the renderer or its output. Occlusion, parenthood and behavior are unknown.
export async function replay(file) {
  let capture;
  try { capture=JSON.parse(readFileSync(file,'utf8')); }
  catch { throw new Error('Unreadable local capture'); }
  const {kind,currentContextRef,evidenceSidecar}=capture ?? {};
  if (kind!=='nnanything.browser-capture-bundle.v1' || typeof currentContextRef!=='string' ||
      !currentContextRef || !evidenceSidecar || typeof evidenceSidecar!=='object' || Array.isArray(evidenceSidecar))
    throw new Error('Expected a capture bundle v1 with an active context');
  const rects=Object.values(evidenceSidecar).filter(item=>item?.contextRef===currentContextRef).map(item=>{
    const {x,y,width,height}=item.clippedRect ?? {};
    if (![x,y,width,height].every(Number.isFinite) || x< -8192 || y< -8192 || width<=0 || height<=0 ||
        x+width>8192 || y+height>8192) throw new Error('Invalid or unsupported clipped rectangle');
    return {x,y,width,height};
  });
  if (!rects.length || rects.length>4096) throw new Error('Unsupported active rectangle count');
  const origin={x:Math.floor(Math.min(0,...rects.map(r=>r.x))),y:Math.floor(Math.min(0,...rects.map(r=>r.y)))};
  const canvas={width:Math.ceil(Math.max(0,...rects.map(r=>r.x+r.width))-origin.x),
    height:Math.ceil(Math.max(0,...rects.map(r=>r.y+r.height))-origin.y)};
  if(canvas.width>8192 || canvas.height>8192) throw new Error('Unsupported canvas');
  const {page,finish}=await offlinePage(canvas);
  try {
    const objects=await page.evaluate(({boxes,origin})=>{
      for(const {x,y,width,height} of boxes){
        const node=document.createElement('div');
        Object.assign(node.style,{position:'absolute',left:(x-origin.x)+'px',top:(y-origin.y)+'px',width:width+'px',height:height+'px'});
        document.body.append(node);
      }
      return Array.from(document.body.children,node=>{
        const {x,y,width,height}=node.getBoundingClientRect();
        return {x:x+origin.x,y:y+origin.y,width,height};
      });
    },{boxes:rects,origin});
    const maxError=Math.max(...objects.flatMap((obj,i)=>Object.keys(obj).map(k=>Math.abs(rects[i][k]-obj[k]))));
    if(objects.length!==rects.length || maxError>0.05) throw new Error('Geometry replay mismatch');
    return {domain:'browser',split:'quarantine',status:'unlabeled',kind:'geometry-only',
      canvas,origin,objects,maxError};
  } finally { await finish(); }
}
