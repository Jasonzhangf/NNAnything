import { DOMInspectorController } from "./controller.js";
import { openDemonstration } from "./demonstration.js";
import type { BrowserWeightAsset } from "nnanything/browser-classify";
import visualOverlayGraph from "../workflows/browser-visual-overlay.graph.json";
import captureGraph from "../workflows/browser-capture.graph.json";

declare const __NNANYTHING_BROWSER_WEIGHT_ASSET__: BrowserWeightAsset | undefined;

declare global {
  interface Window {
    __nnanything_inspector_singleton__?: DOMInspectorController;
    __nnDemoActive?: () => void;
  }
}

(async function () {
  if(window.__nnDemoActive) return window.__nnDemoActive();
  const allowed=!chrome.extension.inIncognitoContext && window===window.top && /^https?:$/.test(location.protocol);
  const start=(ticket?:string)=>{
    window.__nnanything_inspector_singleton__?.destroy();
    window.__nnDemoActive=openDemonstration(()=>{delete window.__nnDemoActive;},ticket);
  };
  if(allowed){
    const offer=await chrome.runtime.sendMessage<{ticket:string}|null>({type:"demo.offer"});
    if(offer?.ticket) return start(offer.ticket);
  }
  if (window.__nnanything_inspector_singleton__) {
    window.__nnanything_inspector_singleton__.toggle();
  } else {
    const initialWeight = __NNANYTHING_BROWSER_WEIGHT_ASSET__;
    const controller = new DOMInspectorController({
      visualOverlayGraph,
      captureGraph,
      document,
      window,
      ...(initialWeight ? { initialWeight } : {}),
    });
    window.__nnanything_inspector_singleton__ = controller;
    if(allowed) controller.openDemo=()=>start();
    controller.mount();
  }
})();
