import { checkDemo } from "./demonstration.js";

// No page inspection or action listeners until an explicit recording.
if(!chrome.extension.inIncognitoContext && window===window.top){
  const wake=()=>{if(!document.hidden && chrome.runtime.id) void checkDemo();};
  document.addEventListener("visibilitychange",wake);
  window.addEventListener("pageshow",wake);
  chrome.runtime.onMessage.addListener((message,sender)=>{
    if(sender.id===chrome.runtime.id && !sender.tab && message.type==="demo.activated") wake();
    return false;
  });
  wake();
}
