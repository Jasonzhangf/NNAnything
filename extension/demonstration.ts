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
type Step = {op:Op;kind:Kind;targetRef:number;segment:number;atMs:number;before:ReturnType<typeof observe>;
  after:ReturnType<typeof observe>;markedError:boolean};
export type Demonstration = {
  schema:"nn-browser.demonstration.v1";actor:"human";origin:"extension";id:string;
  task:"search"|"browse"|"unspecified";createdAt:number;steps:Step[];
  userConfirmed:true;trainingApproved:false;truth:"unknown";
};
export function stepTitle(s:Step){
  return labels[s.op]+(s.op==="MOUSE_CLICK_AT"?" · "+kinds[s.kind]:"")+" #"+s.targetRef;
}

const controls = {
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
  ready:"教浏览器完成一项任务", recording:"示范中", paused:"已暂停", review:"任务完成了吗？",
  discard:"放弃这次示范？",saving:"正在保存",saved:"已保存到此浏览器",
};
const guidance:Record<Phase,string>={
  ready:"点击「开始示范」后照常操作，结束时点「完成」。只记录当前页面的操作和状态，不保存输入原文。刷新或离开会丢弃草稿。",
  recording:"误点可撤销。离开此页前请完成并保存。",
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

export function openDemonstration(disposed:()=>void){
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
  const id=Array.from(crypto.getRandomValues(new Uint32Array(4)),x=>x.toString(16).padStart(8,"0")).join("");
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
    monitor.disconnect();life.abort();steps.length=0;pending=undefined;lastTarget=undefined;
    host.remove();disposed();
  }
  function show(next:Phase,message=""){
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
  const actions:Record<Control,()=>void>={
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
        add(line,"span",`${i+1}. ${stepTitle(s)} · 第${s.segment}段`);
        button(line,s.markedError?"取消标错":"标记错误",()=>{s.markedError=!s.markedError;render();});
        button(line,"从这里重做",()=>truncate(i));
      });
    }
    const nav=add(panel,"nav");
    for(const label of controls[phase]){
      const b=button(nav,label,actions[label]);
      if(["开始示范","继续示范","确认完成并保存","完成"].includes(label)) b.className="primary";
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
    pending?.();
    const now=performance.now(), last=steps.at(-1);
    const kind:Kind=op==="WHEEL_SCROLL"?"page":search?"search":target.matches("button,[role=button],input")?"button":
      target.matches("a")?"link":target.matches("select")?"select":"other";
    const merge=last && last.op===op && lastTarget===target && (op==="KEY_TYPE_TEXT" || (op==="WHEEL_SCROLL" && now-lastTime<300));
    if(!refs.has(target)) refs.set(target,++sequence);
    const before=event instanceof MouseEvent && event.type==="click" && event.detail>0 && pointer?.target===target
      ? pointer.before : observe(target);
    pointer=undefined;
    const step:Step=merge?last:{op,kind,targetRef:refs.get(target)!,segment,atMs:Math.floor(now-start),before,after:null,markedError:false};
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
    if(document.hidden && phase==="recording") pause("切换标签页后已暂停，请确认页面再继续。");
  },{signal:life.signal});
  window.addEventListener("pagehide",close,{signal:life.signal});
  show("ready");
  return ()=>{if(phase==="recording") pause("");else if(phase==="ready" || phase==="saved") close();};
}
