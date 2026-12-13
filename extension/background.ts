import { demonstrationStore } from "./demo-store.js";

// activeTab belongs to one tab. Only the browser can identify its opener.
async function relay(tab:chrome.tabs.Tab,message:{type:string;ticket?:string}){
  const id=tab.id, from=tab.openerTabId;
  if(!id || !from || tab.incognito || from===id) return null;
  const source=await chrome.tabs.get(from);
  if(source.incognito || source.windowId!==tab.windowId) return null;
  if(["demo.offer","demo.snapshot","demo.claim"].includes(message.type) && !tab.active) return null;
  return chrome.tabs.sendMessage(from,{...message,child:id},{frameId:0});
}

function indicate(tab:chrome.tabs.Tab,type:string){
  if(!tab.openerTabId || tab.incognito) return;
  // Never inject into the result page until the user grants activeTab there.
  void relay(tab,{type}).then(async offer=>{
    if(!offer?.ticket || !tab.id) return;
    await chrome.action.setBadgeText({tabId:tab.id,text:"续"});
    await chrome.action.setTitle({tabId:tab.id,title:"点击扩展，在此页继续示范"});
  }).catch(()=>{/* Most tabs do not have a recorder in their opener. */});
}
chrome.tabs.onCreated.addListener(tab=>indicate(tab,"demo.child"));
// Chromium clears tab-specific badges on a navigation commit.
chrome.tabs.onUpdated.addListener((_id,change,tab)=>{
  if(change.status==="loading") indicate(tab,"demo.loading");
  if(change.status==="complete") indicate(tab,"demo.complete");
});

chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(sender.id!==chrome.runtime.id || !sender.tab || sender.tab.incognito || sender.frameId!==0) return false;
  if(["demo.offer","demo.snapshot","demo.claim"].includes(message?.type) && sender.tab.id){
    chrome.tabs.get(sender.tab.id).then(tab=>relay(tab,message)).then(reply,()=>reply(null));
    return true;
  }
  const work=message?.type==="demo.save" ? demonstrationStore("add",message.demo)
    : message?.type==="demo.library" ? chrome.runtime.openOptionsPage() : null;
  if(!work) return false;
  work.then(()=>reply({ok:true}),()=>reply({ok:false}));
  return true;
});

const RESTRICTED_PROTOCOLS = [
  "chrome:",
  "chrome-extension:",
  "edge:",
  "about:",
  "view-source:",
  "devtools:",
];

function isRestrictedUrl(url?: string | null): boolean {
  if (!url) return true;
  return RESTRICTED_PROTOCOLS.some((proto) => url.startsWith(proto));
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;

  if (isRestrictedUrl(tab.url)) {
    await chrome.action.setBadgeText({ tabId: tab.id, text: "ERR" });
    await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: "#ef4444" });
    await chrome.action.setTitle({
      tabId: tab.id,
      title: `Cannot inspect restricted page: ${tab.url || "unsupported protocol"}`,
    });
    return;
  }

  try {
    await chrome.action.setBadgeText({ tabId: tab.id, text: "" });
    await chrome.action.setTitle({
      tabId: tab.id,
      title: "NNAnything DOM Inspector",
    });

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content.js"],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await chrome.action.setBadgeText({ tabId: tab.id, text: "ERR" });
    await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: "#ef4444" });
    await chrome.action.setTitle({
      tabId: tab.id,
      title: `Injection failed: ${message}`,
    });
  }
});
