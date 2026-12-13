// Page values, labels, raw keys and URLs never enter a demonstration.
const labels = {
  MOUSE_CLICK_AT:"点击", KEY_TYPE_TEXT:"输入搜索内容", KEY_PRESS_COMBO:"按回车",
  WHEEL_SCROLL:"滚动", SELECT_OPTION:"选择选项",
};
type Op=keyof typeof labels;
const kinds = {button:"按钮",link:"链接",search:"搜索框",select:"选择框",page:"页面",other:"其他元素"};
type Kind=keyof typeof kinds;
function observe(target:Element) {
  if(!target.isConnected) return null;
  return {focused:document.activeElement===target,
    enabled:!target.matches(":disabled,[aria-disabled=true]"),scrollY:Math.round(window.scrollY)};
}
type Step = {op:Op;kind:Kind;targetRef:number;pageRef:number;segment:number;atMs:number;before:ReturnType<typeof observe>;
  after:ReturnType<typeof observe>;markedError:boolean};
export type Demonstration = {
  schema:"nn-browser.demonstration.v1";actor:"human";origin:"extension";id:string;
  task:"search"|"browse"|"unspecified";createdAt:number;steps:Step[];
  userConfirmed:true;trainingApproved:false;truth:"unknown";
};
export function stepTitle(s:Step){
  return labels[s.op]+(s.op==="MOUSE_CLICK_AT"?" · "+kinds[s.kind]:"")+" #"+s.targetRef;
}

type Draft={id:string;task:Demonstration["task"];pageRef:number;segment:number;sequence:number;elapsed:number;steps:Step[]};
const controls = {
  offered:["在此页继续示范","关闭"],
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
const titles:Record<Phase,string>={
  offered:"继续刚才的示范？",receiving:"正在接续示范",
  ready:"教浏览器完成一项任务", recording:"示范中", paused:"已暂停", review:"任务完成了吗？",
  discard:"放弃这次示范？",saving:"正在保存",saved:"已保存到此浏览器",
};
const guidance:Record<Phase,string>={
  ready:"点「开始示范」后照常操作。搜索打开新标签时，保留原页，在新页点扩展图标「续」。结束时点「完成」。不保存输入原文，刷新录制页会丢弃草稿。",
  offered:"此页由录制中的页面打开。继续后，原页停止录制，之前的步骤保留。关闭则保留原页草稿。",
  receiving:"请保留两个页面，直到显示「示范中」。",
  recording:"搜索打开新标签页时，请保留本页，在新页点击扩展图标继续。误点可撤销。",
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

function sensitive(){
  return !!document.querySelector('input[type=password],[autocomplete*="cc-" i],[autocomplete~="one-time-code" i],iframe[src*="captcha" i],[id*="captcha" i],[class*="captcha" i]') ||
    /(?:^|\n)\s*(?:安全验证|验证码|请完成安全验证|访问异常|验证您是否是真人|verify you are human|checking your browser|captcha|too many requests)(?:\s|$)/i.test(document.body?.innerText??"");
}

export function openDemonstration(disposed:()=>void,ticket?:string){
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
  let sequence=0;
  let id=Array.from(crypto.getRandomValues(new Uint32Array(4)),x=>x.toString(16).padStart(8,"0")).join("");
  let revision=0,pageRef=1,claimant:number|undefined;
  const children=new Map<number,"created"|"loading"|"complete">();
  let switched=false;
  let task:Demonstration["task"]="unspecified";
  let pending:(()=>void)|undefined;
  let pointer:{target:Element;before:ReturnType<typeof observe>}|undefined;
  let lastTarget:Element|undefined;
  let lastTime=0;
  const monitor=new MutationObserver(()=>{
    if(!host.isConnected) close();
    else if(phase==="recording" && sensitive()) pause("检测到敏感表单或验证提示，已暂停。");
  });
  monitor.observe(document.documentElement,{childList:true,subtree:true,characterData:true,
    attributes:true,attributeFilter:["type","autocomplete","hidden","aria-hidden"]});
  function close(){
    chrome.runtime.onMessage.removeListener(onTransfer);
    monitor.disconnect();life.abort();steps.length=0;pending=undefined;lastTarget=undefined;
    host.remove();disposed();
  }
  function show(next:Phase,message="",allowTransfer=false){
    switched=allowTransfer;
    if(!switched){children.clear();revision++;claimant=undefined;}
    pending?.();lastTarget=undefined;pointer=undefined;
    phase=next;notice=message;render();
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
  // A child must be observed while the source is live. Only the first claimant
  // for this exact draft revision can consume it. No draft is stored on disk.
  const onTransfer:chrome.runtime.Listener=(message,sender,reply)=>{
    if(sender.id!==chrome.runtime.id || sender.tab || !host.isConnected ||
      !(phase==="recording" || (phase==="paused" && switched))) return false;
    const child=message.child;
    if(message.type==="demo.child" && ["MOUSE_CLICK_AT","KEY_PRESS_COMBO"].includes(steps.at(-1)?.op??"")){
      children.set(child,"created");
    }
    if(!children.has(child)) return false;
    // A tab id survives navigation. Only its initial load can receive this draft.
    if(message.type==="demo.loading"){
      if(children.get(child)==="created") children.set(child,"loading");
      else children.delete(child);
      return false;
    }
    if(message.type==="demo.complete") children.set(child,"complete");
    const current=id+"-"+revision;
    if(message.type==="demo.complete" || message.type==="demo.offer") reply({ticket:current});
    else if(message.ticket===current && message.type==="demo.snapshot"){
      claimant=child;
      show("paused","新标签页正在接续示范，请保留此页。",true);
      reply({id,task,pageRef,segment,sequence,elapsed:performance.now()-start,steps} satisfies Draft);
    }else if(message.ticket===current && message.type==="demo.claim" && switched && claimant===child){
      close();reply({ok:true});
    }
    return false;
  };
  chrome.runtime.onMessage.addListener(onTransfer);
  async function receive(){
    if(document.hidden || sensitive()){show("offered","此页不可录制。请关闭提示，回到原标签页继续。");return;}
    show("receiving");
    const draft=await chrome.runtime.sendMessage<Draft|null>({type:"demo.snapshot",ticket}).catch(()=>null);
    if(!draft || !host.isConnected || document.hidden || sensitive()){
      show("offered","未能接续。请回到原页核对草稿。");return;
    }
    const claimed=await chrome.runtime.sendMessage({type:"demo.claim",ticket}).catch(()=>null);
    if(!claimed?.ok){show("offered","原草稿已变化或不可用。请回到原页核对。");return;}
    id=draft.id;task=draft.task;segment=draft.segment;sequence=draft.sequence;pageRef=draft.pageRef+1;
    start=performance.now()-draft.elapsed;
    for(const step of draft.steps) steps.push(step);
    if(sensitive() || document.hidden) pause("已接续，页面不可录制，已暂停。");
    else resume();
  }
  const actions:Record<Control,()=>void>={
    "在此页继续示范":receive,
    "开始示范":resume,"继续示范":resume,"暂停":()=>pause(""),
    "撤销上一步":()=>truncate(steps.length-1),"完成":()=>show("review"),
    "取消":()=>show("discard"),"放弃并删除":close,"关闭":close,
    "返回草稿":()=>pause(""),
    "查看已保存示范":async()=>{
      const ok=await chrome.runtime.sendMessage({type:"demo.library"}).catch(()=>null);
      if(!ok?.ok) show(phase,"无法打开示范库，请检查扩展。");
    },
    "确认完成并保存":async()=>{
      show("saving");
      const demo:Demonstration={schema:"nn-browser.demonstration.v1",actor:"human",origin:"extension",
        id,task,createdAt:Date.now(),steps,userConfirmed:true,trainingApproved:false,truth:"unknown"};
      const reply=await chrome.runtime.sendMessage({type:"demo.save",demo}).catch(()=>null);
      if(!reply?.ok){show("review","保存未确认，请查看示范库核对。");return;}
      steps.length=0;show("saved");
    },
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
        button(line,s.markedError?"取消标错":"标记错误",()=>{s.markedError=!s.markedError;render();});
        button(line,"从这里重做",()=>truncate(i));
      });
    }
    const nav=add(panel,"nav");
    for(const label of controls[phase]){
      const b=button(nav,label,actions[label]);
      if(["开始示范","继续示范","确认完成并保存","完成","在此页继续示范"].includes(label)) b.className="primary";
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
    const target=event.target.closest("button,a,input,textarea,select,[contenteditable],[role=button],[role=searchbox]")??event.target;
    const search=target.matches('input[type=search],[role=searchbox]') && !target.matches('input[type=password]');
    if(!search && target.matches('input:not([type=button],[type=submit]),textarea,[contenteditable]')){
      pause("该输入区域不在示范范围，已暂停。");return;
    }
    if(event.type==="pointerdown"){
      pending?.();
      pointer={target,before:observe(target)};
      return;
    }
    const op:Op|undefined=event.type==="click"?"MOUSE_CLICK_AT":event.type==="wheel"?"WHEEL_SCROLL":
      event.type==="input" && search?"KEY_TYPE_TEXT":event.type==="change" && target.matches("select")?"SELECT_OPTION":
      event instanceof KeyboardEvent && event.key==="Enter" && search && !event.repeat?"KEY_PRESS_COMBO":undefined;
    if(!op) return;
    children.clear();revision++;
    pending?.();
    const now=performance.now(), last=steps.at(-1);
    const kind:Kind=op==="WHEEL_SCROLL"?"page":search?"search":target.matches("button,[role=button],input")?"button":
      target.matches("a")?"link":target.matches("select")?"select":"other";
    const merge=last && last.op===op && lastTarget===target && (op==="KEY_TYPE_TEXT" || (op==="WHEEL_SCROLL" && now-lastTime<300));
    if(!refs.has(target)) refs.set(target,++sequence);
    const before=event instanceof MouseEvent && event.type==="click" && event.detail>0 && pointer?.target===target
      ? pointer.before : observe(target);
    pointer=undefined;
    const step:Step=merge?last:{op,kind,targetRef:refs.get(target)!,pageRef,segment,atMs:Math.floor(now-start),before,after:null,markedError:false};
    lastTarget=target;lastTime=now;
    if(!merge) steps.push(step);
    const finish=()=>{if(pending===finish){step.after=observe(target);pending=undefined;}};
    pending=finish;requestAnimationFrame(finish);
    count.textContent=steps.length+" 步";
    panel.querySelectorAll("nav button").forEach(b=>b.removeAttribute("disabled"));
  }
  for(const type of ["pointerdown","click","input","change","keydown","wheel"]){
    window.addEventListener(type,capture,{capture:true,passive:true,signal:life.signal});
  }
  document.addEventListener("visibilitychange",()=>{
    if(document.hidden && phase==="recording"){
      show("paused","已暂停。若搜索打开新标签页，请在新页点击扩展图标继续。",true);
    }
  },{signal:life.signal});
  window.addEventListener("pagehide",close,{signal:life.signal});
  show(ticket?"offered":"ready");
  return ()=>{if(phase==="recording") pause("");else if(phase==="ready" || phase==="offered" || phase==="saved") close();};
}
