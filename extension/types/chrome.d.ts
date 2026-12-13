declare namespace chrome {
  namespace dom { function openOrClosedShadowRoot(element:Element):ShadowRoot|null; }
  namespace runtime {
    const id: string;
    function sendMessage<T={ok:boolean}>(message:unknown):Promise<T>;
    function openOptionsPage():Promise<void>;
    type Listener=(message:any,sender:{id?:string;tab?:chrome.tabs.Tab;frameId?:number},
        reply:(value:unknown)=>void)=>boolean;
    const onMessage: {
      addListener(listener:Listener):void;
      removeListener(listener:Listener):void;
    };
  }
  namespace extension { const inIncognitoContext:boolean; }
  export namespace action {
    export function setBadgeText(details: { tabId?: number; text: string }): Promise<void>;
    export function setBadgeBackgroundColor(details: { tabId?: number; color: string }): Promise<void>;
    export function setTitle(details: { tabId?: number; title: string }): Promise<void>;
    export const onClicked: {
      addListener(callback: (tab: chrome.tabs.Tab) => void | Promise<void>): void;
    };
  }

  export namespace tabs {
    export interface Tab {
      id?: number;
      openerTabId?: number;
      windowId?: number;
      active?: boolean;
      url?: string;
      title?: string;
      [key: string]: unknown;
    }
    export const onCreated:{addListener(listener:(tab:Tab)=>void):void};
    export const onUpdated:{addListener(listener:(id:number,change:{status?:string},tab:Tab)=>void):void};
    export function get(tabId:number):Promise<Tab>;
    export function sendMessage(tabId:number,message:unknown,options:{frameId:number}):Promise<any>;
  }

  export namespace scripting {
    export function executeScript(injection: {
      target: { tabId: number; allFrames?: boolean };
      files?: string[];
      func?: (...args: any[]) => any;
      args?: any[];
    }): Promise<any[]>;
  }
}
