import { updateDraft } from "./demo-store.js";

// Dispatch immediately from the content script, including the click that
// navigates away. Serialize transactions here, outside the page lifetime.
let queue=Promise.resolve();
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  const tab=sender.tab;
  if(sender.id!==chrome.runtime.id || !tab?.id || tab.incognito || sender.frameId!==0 || !sender.documentId) return false;
  if(message.type==="demo.library"){
    chrome.runtime.openOptionsPage().then(()=>reply({ok:true}),()=>reply({ok:false}));
    return true;
  }
  if(!["demo.status","demo.start","demo.write","demo.claim","demo.discard","demo.save"].includes(message.type)) return false;
  const owner=tab.id+"/"+sender.documentId;
  queue=queue.then(async()=>{
    if(["demo.status","demo.start","demo.claim"].includes(message.type) && !(await chrome.tabs.get(tab.id!)).active){
      reply(message.type==="demo.status"?null:{ok:false});return;
    }
    const result=await updateDraft(message,owner);
    if(result && typeof result==="object" && "previous" in result && typeof result.previous==="string" && result.previous!==owner){
      const [previous,documentId]=result.previous.split("/");
      void chrome.tabs.sendMessage(Number(previous),{type:"demo.retired"},{documentId}).catch(()=>{ /* Closed source. */ });
    }
    reply(result);
  }).catch(()=>reply({error:"DRAFT_STORAGE_FAILED"}));
  return true;
});
chrome.tabs.onActivated.addListener(({tabId})=>{
  void chrome.tabs.sendMessage(tabId,{type:"demo.activated"},{frameId:0}).catch(()=>{ /* Not an eligible document. */ });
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
