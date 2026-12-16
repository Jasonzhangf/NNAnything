// Page values, labels, raw keys and URLs never enter a demonstration.
const labels = {
  MOUSE_CLICK_AT:"点击", KEY_TYPE_TEXT:"输入搜索内容", KEY_PRESS_COMBO:"按回车",
  WHEEL_SCROLL:"滚动", SELECT_OPTION:"选择选项",
};
type Op=keyof typeof labels;
const kinds = {button:"按钮",link:"链接",search:"搜索框",select:"选择框",page:"页面",other:"其他元素"};
type Kind=keyof typeof kinds;
const regions={
  listitem:["li,[role=listitem]","列表项"],article:["article,[role=article]","文章"],
  row:["tr,[role=row]","表格行"],nav:["nav,[role=navigation]","导航"],
  dialog:["dialog,[role=dialog]","对话框"],form:["form,[role=form]","表单"],
} as const;
type Region=keyof typeof regions;
const regionTypes=Object.keys(regions) as Region[];
const regionSelector=regionTypes.map(k=>regions[k][0]).join(",");
const directions={down:"向下",up:"向上",left:"向左",right:"向右"};
type Direction=keyof typeof directions;
const idleMs:Partial<Record<Op,number>>={WHEEL_SCROLL:300,KEY_TYPE_TEXT:800};
function scrollSurface(element:Element,direction?:Direction){
  const horizontal=direction==="left" || direction==="right";
  for(let el:Element|null=element;el && el!==document.scrollingElement;el=el.parentElement){
    if(horizontal?el.scrollWidth<=el.clientWidth:el.scrollHeight<=el.clientHeight) continue;
    const style=getComputedStyle(el);
    if(["auto","scroll","overlay"].includes(horizontal?style.overflowX:style.overflowY)) return el;
  }
  return document.scrollingElement??document.documentElement;
}
function observe(target:Element) {
  if(!target.isConnected) return null;
  return {focused:document.activeElement===target,
    enabled:!target.matches(":disabled,[aria-disabled=true]"),scrollY:Math.round(window.scrollY)};
}
type Step = {op:Op;kind:Kind;targetRef:number;pageRef:number;segment:number;atMs:number;before:ReturnType<typeof observe>;
  after:ReturnType<typeof observe>;markedError:boolean;direction?:Direction;
  context?:{scrollRef:number;region:Region|null;regionRef:number|null}};
export type Demonstration = {
  schema:"nn-browser.demonstration.v1";actor:"human";origin:"extension";id:string;
  task:"search"|"browse"|"unspecified";createdAt:number;steps:Step[];
  userConfirmed:true;trainingApproved:false;truth:"unknown";
};
export function stepTitle(s:Step){
  const area=s.context?.region?" · "+regions[s.context.region][1]+" #"+s.context.regionRef:"";
  return (s.direction?directions[s.direction]:"")+labels[s.op]+(s.op==="MOUSE_CLICK_AT"?" · "+kinds[s.kind]:"")+" #"+s.targetRef+area;
}

export type Draft={id:string;task:Demonstration["task"];pageRef:number;segment:number;sequence:number;elapsed:number;steps:Step[];state:Stored};
type Offer={id:string;epoch:number;revision:number;state:Stored;count:number};
const draftState={recording:"示范中",paused:"已暂停",review:"待核对",discard:"待确认放弃"};
function offerText(offer:Offer){
  return `本地草稿 · ${draftState[offer.state]} · ${offer.count} 步。${guidance.offered}`;
}
const controls = {
  binding:["确认是搜索框","返回草稿","取消"],
  offered:["在此页继续示范","放弃并删除","关闭"],
  failed:["放弃并删除","关闭"],
  receiving:[],
  ready:["开始示范","查看已保存示范","关闭"],
  recording:["暂停","撤销上一步","完成","取消"],
  paused:["继续示范","撤销上一步","完成","取消"],
  review:["确认完成并保存","继续示范","取消"],
  discard:["放弃并删除","返回草稿"],
  saving:[],
  saved:["查看已保存示范","关闭"],
} as const;
type Phase=keyof typeof controls;
type Control=typeof controls[Phase][number];
const persistent={recording:"recording",binding:"paused",paused:"paused",review:"review",discard:"discard"} as const;
type Stored=typeof persistent[keyof typeof persistent];
const titles:Record<Phase,string>={
  binding:"已暂停，这是搜索框吗？",failed:"草稿未同步",
  offered:"有未完成的示范",receiving:"正在接续示范",
  ready:"教浏览器完成一项任务", recording:"示范中", paused:"已暂停", review:"任务完成了吗？",
  discard:"放弃这次示范？",saving:"正在保存",saved:"已保存到此浏览器",
};
const guidance:Record<Phase,string>={
  binding:"此文本框没有搜索标记。仅在确认用于公开搜索时继续，再点击原框并重新输入。此前的输入未记录。",
  failed:"已停止记录，可点击「放弃并删除」清除本地草稿，或关闭提示。",
  ready:"开始后每步保存到本地，不保存输入原文。新标签页会提示接续。结束时点「完成」。",
  offered:"确认后才在本页记录。点「放弃并删除」可立即结束录制；点「关闭」只在本页隐藏提示。",
  receiving:"正在读取本地草稿，请稍候。",
  recording:"操作逐步保存到本地。换页后请在新页确认接续。误点可撤销。",
  paused:"暂停期间不记录。请自行恢复网页，继续后将另起一段。",
  review:"核对步骤后再确认。可标记错误，或从某一步开始重做。保存仅供本地分析。",
  discard:"删除本次全部草稿，不会撤销已发生的网页操作。",
  saving:"请留在此页。",saved:"仅保存在扩展内，未上传或用于训练。",
};
const style=`
  :host{all:initial!important;position:fixed!important;inset:14px 14px auto auto!important;
    z-index:2147483647!important;display:block!important}
  :host([data-left]){inset:14px auto auto 14px!important}
  section{box-sizing:border-box;font:14px/1.55 system-ui,sans-serif;width:min(368px,94vw);
    color:#15243a;background:white;border:1px solid #d5dfea;border-radius:16px;padding:17px;
    box-shadow:0 8px 36px #0e25432b;max-height:90vh;overflow:auto}
  header,nav,li{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  header{font-weight:650;font-size:16px;justify-content:space-between}
  small{font-size:12px;color:#476076;font-weight:500}
  p{color:#536579;margin:8px 0 13px;font-size:13px}
  button,select{font:inherit;font-size:13px;color:#19334d;padding:7px 10px;border-radius:8px;
    background:#eff4f8;border:0;cursor:pointer}button:hover{background:#dde8f3}
  button:focus-visible,select:focus-visible{outline:3px solid #80b5ff}
  button:disabled{opacity:.45;cursor:default}button.primary{background:#135f57;color:white}
  button.danger{background:#fef0ee;color:#a42220}select{margin-bottom:12px}
  ol{padding:0;margin:8px 0;max-height:43vh;overflow:auto}
  li{padding:9px 0;border-top:1px solid #e0e8ef;font-size:13px}
  li span{flex:1}li button{padding:4px 7px;font-size:12px}strong{color:#b62f24}
`;

const searchFields=[
  'input[type=search]', '[role=searchbox]', '[enterkeyhint=search i]',
  'search input', '[role=search] input', '[role=searchbox] input',
].join(",");
function eligibleInput(target:Element):target is HTMLInputElement{
  return target instanceof HTMLInputElement && ["text","search"].includes(target.type) &&
    ["","off","on"].includes(target.autocomplete);
}
function sensitive(){
  return !!document.querySelector('input[type=password],[autocomplete*="cc-" i],[autocomplete~="one-time-code" i],iframe[src*="captcha" i],[id*="captcha" i],[class*="captcha" i]') ||
    /(?:^|\n)\s*(?:安全验证|验证码|请完成安全验证|访问异常|验证您是否是真人|verify you are human|checking your browser|captcha|too many requests)(?:\s|$)/i.test(document.body?.innerText??"");
}

declare global {
  interface Window { __nnDemoActive?: (retire?:boolean)=>void; __nnDemoDismissed?: string }
}

export async function checkDemo(){
  if(window.__nnDemoActive || document.hidden) return !!window.__nnDemoActive;
  const status=await chrome.runtime.sendMessage<Offer|null|{error:string}>({type:"demo.status"}).catch(()=>({error:"unavailable"}));
  if(status && !window.__nnDemoActive && !document.hidden){
    if("error" in status) return false;
    if(window.__nnDemoDismissed===status.id) return false;
    mountDemo(status);
  }
  return !!window.__nnDemoActive;
}

export function mountDemo(offer?:Offer){
  if(window.__nnDemoActive) return;
  delete window.__nnDemoDismissed;
  window.__nnDemoActive=openDemonstration(()=>{delete window.__nnDemoActive;},offer);
}

function openDemonstration(disposed:()=>void,offer?:Offer){
  const host=document.createElement("div");
  host.id="nn-demonstration";
  const shadow=host.attachShadow({mode:"closed"});
  const css=document.createElement("style");
  css.textContent=style;
  const panel=document.createElement("section");
  panel.setAttribute("aria-label","操作示范");
  shadow.append(css,panel);
  document.documentElement.append(host);
  const life=new AbortController();
  let phase:Phase="ready",segment=0,notice="",start=0;
  let left=false;
  const steps:Step[]=[];
  const refs=new WeakMap<Element,number>();
  let candidate:HTMLInputElement|undefined,confirmed:HTMLInputElement|undefined;
  let sequence=0;
  let id=Array.from(crypto.getRandomValues(new Uint32Array(4)),x=>x.toString(16).padStart(8,"0")).join("");
  let epoch=1,pageRef=1,started=false;
  // A passive wheel callback may already see the compositor's new offset.
  // Keep only the last observed viewport position, never persist scroll events.
  let viewportY=Math.round(window.scrollY);
  window.addEventListener("scroll",()=>{viewportY=Math.round(window.scrollY);},{passive:true,signal:life.signal});
  let task:Demonstration["task"]="unspecified";
  function ref(el:Element){
    if(!refs.has(el)) refs.set(el,++sequence);
    return refs.get(el)!;
  }
  let pending:{step:Step;target:Element;last:number;timer?:number}|undefined;
  function settle(nextWheelStart?:number){
    if(!pending) return;
    const {step,target,timer}=pending;
    clearTimeout(timer);
    pending=undefined;
    step.after=observe(target);
    if(step.after && nextWheelStart!==undefined) step.after.scrollY=nextWheelStart;
    if(step.after) persist();
  }
  function scheduleEnd(){
    const current=pending!;
    const delay=idleMs[current.step.op];
    const end=()=>{if(pending===current) settle();};
    if(delay===undefined) requestAnimationFrame(end);
    else {
      clearTimeout(current.timer);
      current.timer=window.setTimeout(end,delay);
    }
  }
  let pointer:{target:Element;before:ReturnType<typeof observe>}|undefined;
  const monitor=new MutationObserver(()=>{
    if(!host.isConnected) close();
    else if(phase==="recording" && sensitive()) pause("检测到敏感表单或验证提示，已暂停。");
  });
  monitor.observe(document.documentElement,{childList:true,subtree:true,characterData:true,
    attributes:true,attributeFilter:["type","autocomplete","hidden","aria-hidden"]});
  const onRetire:chrome.runtime.Listener=(message,sender)=>{
    if(sender.id===chrome.runtime.id && !sender.tab && message.type==="demo.retired") close();
    return false;
  };
  chrome.runtime.onMessage.addListener(onRetire);
  function close(){
    if(life.signal.aborted) return;
    chrome.runtime.onMessage.removeListener(onRetire);
    clearTimeout(pending?.timer);
    monitor.disconnect();life.abort();steps.length=0;pending=undefined;
    host.remove();disposed();
  }
  function persist(){
    if(!(phase in persistent) || !segment || life.signal.aborted) return;
    const draft:Draft={id,task,pageRef,segment,sequence,elapsed:performance.now()-start,steps,
      state:persistent[phase as keyof typeof persistent]};
    const type=started?"demo.write":"demo.start";
    started=true;
    void chrome.runtime.sendMessage({type,id,epoch,draft}).then(result=>{
      if(!result?.ok && !life.signal.aborted) show("failed");
    }).catch(()=>{if(!life.signal.aborted) show("failed");});
  }
  function show(next:Phase,message=""){
    if(next!=="binding") candidate=undefined;
    settle();pointer=undefined;
    phase=next;notice=message;render();
    persist();
  }
  function pause(message:string){show("paused",message);}
  function truncate(index:number){
    steps.splice(index);
    pause("已撤销记录，网页操作仍然有效。请恢复页面后再继续。");
  }
  function resume(){
    if(sensitive()){show(phase,"此页含敏感表单或验证提示，无法记录。");return;}
    if(!segment) start=performance.now();
    segment++;show("recording");
  }
  async function receive(){
    if(!offer || document.hidden) return;
    show("receiving");
    const result=await chrome.runtime.sendMessage<{ok:boolean;draft:Draft;epoch:number;offer?:Offer}>(
      {type:"demo.claim",id:offer.id,epoch:offer.epoch,revision:offer.revision}).catch(()=>null);
    if(life.signal.aborted) return;
    if(result?.offer){
      offer=result.offer;
      show("offered","草稿有更新，请重新确认。"+offerText(offer));return;
    }
    if(!result?.ok){show("failed","草稿已变更或无法读取，请关闭并重新点击扩展核对。");return;}
    const draft=result.draft;
    epoch=result.epoch;started=true;
    id=draft.id;task=draft.task;segment=draft.segment;sequence=draft.sequence;pageRef=draft.pageRef+1;
    start=performance.now()-draft.elapsed;
    for(const step of draft.steps) steps.push(step);
    if(draft.state==="review" || draft.state==="discard") show(draft.state);
    else if(sensitive() || document.hidden) pause("已恢复草稿，页面不可录制，已暂停。");
    else resume();
  }
  async function finish(type:"demo.save"|"demo.discard"){
    show("saving",type==="demo.discard"?"正在删除本地草稿。":"");
    const targetId=offer && !started ? offer.id : id;
    const result=await chrome.runtime.sendMessage({
      type,id:targetId,epoch,force:type==="demo.discard",
    }).catch(()=>null);
    if(life.signal.aborted) return;
    if(!result?.ok){show("failed");return;}
    if(type==="demo.discard"){delete window.__nnDemoDismissed;close();}
    else{steps.length=0;show("saved");}
  }
  function dismiss(){
    if(phase==="offered" && offer) window.__nnDemoDismissed=offer.id;
    close();
  }
  const actions:Record<Control,()=>void>={
    "确认是搜索框":()=>{
      if(!candidate?.isConnected || !eligibleInput(candidate) || sensitive()){
        pause("输入框已变化或页面含敏感内容，请重新核对。");return;
      }
      confirmed=candidate;
      resume();
    },
    "在此页继续示范":receive,
    "开始示范":resume,"继续示范":resume,"暂停":()=>pause(""),
    "撤销上一步":()=>truncate(steps.length-1),"完成":()=>show("review"),
    "取消":()=>show("discard"),"放弃并删除":()=>finish("demo.discard"),"关闭":dismiss,
    "返回草稿":()=>pause(""),
    "查看已保存示范":async()=>{
      const ok=await chrome.runtime.sendMessage({type:"demo.library"}).catch(()=>null);
      if(!ok?.ok) show(phase,"无法打开示范库，请检查扩展。");
    },
    "确认完成并保存":()=>finish("demo.save"),
  };
  function add<K extends keyof HTMLElementTagNameMap>(parent:HTMLElement,tag:K,text=""){
    const el=document.createElement(tag);el.textContent=text;parent.append(el);return el;
  }
  function button(parent:HTMLElement,text:string,action:()=>void){
    const el=add(parent,"button",text);
    el.onclick=e=>{if(e.isTrusted && el.isConnected) action();};
    return el;
  }
  let count:HTMLElement;
  function render(){
    panel.replaceChildren();
    const header=add(panel,"header");
    add(header,phase==="recording"?"strong":"span",(phase==="recording"?"● ":"")+titles[phase]);
    count=add(header,"small",segment && phase!=="saved"?steps.length+" 步":"NNAnything");
    count.setAttribute("aria-live","polite");
    if(phase==="recording" || phase==="paused"){
      button(header,left?"移到右侧":"移到左侧",()=>{
        left=!left;
        host.toggleAttribute("data-left",left);
        render();
      });
    }
    add(panel,"p",notice||guidance[phase]);
    if(phase==="ready"){
      const select=add(panel,"select");
      select.setAttribute("aria-label","示范任务");
      for(const [value,label] of [["unspecified","暂不指定任务"],["search","搜索"],["browse","浏览"]]){
        add(select,"option",label).value=value;
      }
      select.value=task;
      select.onchange=()=>{task=select.value as typeof task;};
    }
    if(phase==="review"){
      const list=add(panel,"ol");
      steps.forEach((s,i)=>{
        const line=add(list,"li");
        add(line,"span",`${i+1}. ${stepTitle(s)} · 页${s.pageRef} / 段${s.segment}`);
        button(line,s.markedError?"取消标错":"标记错误",()=>{s.markedError=!s.markedError;render();persist();});
        button(line,"从这里重做",()=>truncate(i));
      });
    }
    const nav=add(panel,"nav");
    for(const label of controls[phase]){
      const b=button(nav,label,actions[label]);
      if(["开始示范","继续示范","确认完成并保存","完成","在此页继续示范","确认是搜索框"].includes(label)) b.className="primary";
      if(label==="放弃并删除" || label==="取消") b.className="danger";
      if(label==="完成" || label==="撤销上一步") b.disabled=!steps.length;
    }
  }
  function capture(event:Event){
    if(phase!=="recording" || !event.isTrusted || !host.isConnected || event.composedPath().includes(host)) return;
    if(document.hidden || !host.getClientRects().length || sensitive()){pause("页面不可见或出现敏感内容，已暂停。");return;}
    if(!(event.target instanceof Element)) return;
    // A retargeted event can hide a password field. Do not inspect the shadow tree.
    if(event.composedPath().some(n=>n instanceof ShadowRoot) ||
      (!event.target.matches("input,select,textarea,button") && chrome.dom.openOrClosedShadowRoot(event.target))){
      pause("组件内部的操作不可确认，已暂停。");return;
    }
    let direction:Direction|undefined;
    if(event instanceof WheelEvent){
      if(event.ctrlKey || (!event.deltaX && !event.deltaY)) return;
      direction=Math.abs(event.deltaX)>Math.abs(event.deltaY)
        ? (event.deltaX>0?"right":"left") : (event.deltaY>0?"down":"up");
    }
    const target=direction?scrollSurface(event.target,direction):
      event.target.closest("button,a,input,textarea,select,[contenteditable],[role=button],[role=link],[role=searchbox]")??event.target;
    const search=target instanceof HTMLInputElement
      ? eligibleInput(target) && (target===confirmed || target.matches(searchFields))
      : target.matches('[role=searchbox]');
    if(!search && eligibleInput(target)){
      candidate=target;
      show("binding");return;
    }
    if(!search && target.matches('input:not([type=button],[type=submit]),textarea,[contenteditable]')){
      pause("该输入区域不在示范范围，已暂停。");return;
    }
    if(event.type==="pointerdown"){
      settle();
      pointer={target,before:observe(target)};
      return;
    }
    const op:Op|undefined=event.type==="click"?"MOUSE_CLICK_AT":event.type==="wheel"?"WHEEL_SCROLL":
      event.type==="input" && search?"KEY_TYPE_TEXT":event.type==="change" && target.matches("select")?"SELECT_OPTION":
      event instanceof KeyboardEvent && event.key==="Enter" && search && !event.repeat?"KEY_PRESS_COMBO":undefined;
    if(!op) return;
    const now=performance.now();
    const delay=idleMs[op];
    if(delay!==undefined && pending && pending.target===target && pending.step.op===op &&
       pending.step.direction===direction && now-pending.last<delay){
      pending.last=now;
      scheduleEnd();
      return;
    }
    settle(direction?viewportY:undefined);
    const kind:Kind=op==="WHEEL_SCROLL"?"page":search?"search":target.matches("button,[role=button],input")?"button":
      target.matches("a,[role=link]")?"link":target.matches("select")?"select":"other";
    const before=event instanceof MouseEvent && event.type==="click" && event.detail>0 && pointer?.target===target
      ? pointer.before : observe(target);
    if(direction && before) before.scrollY=viewportY;
    pointer=undefined;
    const step:Step={op,kind,targetRef:ref(target),pageRef,segment,atMs:Math.floor(now-start),before,after:null,markedError:false};
    if(direction) step.direction=direction;
    if(op==="MOUSE_CLICK_AT"){
      const area=target.closest(regionSelector);
      const region=regionTypes.find(k=>area?.matches(regions[k][0]))??null;
      const previous=steps.at(-1);
      const axis=previous?.segment===segment?previous.direction:undefined;
      step.context={scrollRef:ref(scrollSurface(target,axis)),region,regionRef:area?ref(area):null};
    }
    steps.push(step);
    persist();
    pending={step,target,last:now};
    scheduleEnd();
    count.textContent=steps.length+" 步";
    panel.querySelectorAll("nav button").forEach(b=>b.removeAttribute("disabled"));
  }
  for(const type of ["pointerdown","click","input","change","keydown","wheel"]){
    window.addEventListener(type,capture,{capture:true,passive:true,signal:life.signal});
  }
  document.addEventListener("visibilitychange",()=>{
    if(document.hidden && phase!=="saved"){settle();close();}
  },{signal:life.signal});
  window.addEventListener("pagehide",()=>{settle();close();},{signal:life.signal});
  show(offer?"offered":"ready",offer?offerText(offer):"");
  return (retire=false)=>{if(retire) close();else if(phase==="recording") pause("");else if(phase==="ready" || phase==="offered" || phase==="failed" || phase==="saved") close();};
}
