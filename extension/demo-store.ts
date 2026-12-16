import type { Demonstration, Draft } from "./demonstration.js";

// One unfinished demonstration per extension profile. Saving moves it to
// pending in the same transaction, so a crash cannot leave two copies.
function transaction<T>(write:boolean,run:(tx:IDBTransaction,finish:(result:T)=>void)=>void):Promise<T>{
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open("nnanything-demonstrations",2);
    request.onupgradeneeded=()=>{
      const db=request.result;
      if(!db.objectStoreNames.contains("pending")) db.createObjectStore("pending",{keyPath:"id"});
      db.createObjectStore("draft");
    };
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>{
      const db=request.result;
      try{
        const tx=db.transaction(["pending","draft"],write?"readwrite":"readonly");
        let result:T;
        tx.oncomplete=()=>resolve(result);
        tx.onabort=()=>reject(tx.error);
        run(tx,value=>{result=value;});
      }catch(error){reject(error);}
      finally{db.close();}
    };
  });
}

export function demonstrationStore(action:"list"|"delete",record?:Demonstration){
  return transaction<Demonstration[]>(action==="delete",(tx,finish)=>{
    const store=tx.objectStore("pending");
    if(action==="delete" && record){store.delete(record.id);finish([]);return;}
    const rows=store.getAll();
    rows.onsuccess=()=>finish(rows.result);
  });
}

type Active={owner:string;epoch:number;revision:number;draft:Draft};
type Request={type:"demo.status"|"demo.claim"|"demo.start"|"demo.write"|"demo.save"|"demo.discard";
  id:string;epoch:number;revision:number;draft:Draft;force?:boolean};
export function updateDraft(message:Request,owner:string){
  return transaction<unknown>(message.type!=="demo.status",(tx,finish)=>{
    const store=tx.objectStore("draft");
    const read=store.get("current");
    read.onsuccess=()=>{
      const active:Active|undefined=read.result;
      const {type,id,epoch,draft,force}=message;
      const offer=active?{id:active.draft.id,epoch:active.epoch,revision:active.revision,
        state:active.draft.state,count:active.draft.steps.length}:null;
      if(type==="demo.status"){
        finish(offer);
        return;
      }
      if(type==="demo.discard"){
        if(!active){finish({ok:true});return;}
        if(active.draft.id===id || force){
          store.delete("current");
          finish({ok:true,previous:active.owner});return;
        }
        finish({ok:false,offer});return;
      }
      if(type==="demo.start" && !active){
        store.add({owner,epoch:1,revision:1,draft},"current");
        finish({ok:true});return;
      }
      if(!active || active.draft.id!==id || active.epoch!==epoch){finish({ok:false,offer});return;}
      if(type==="demo.claim"){
        if(active.revision!==message.revision){finish({ok:false,offer});return;}
        store.put({...active,owner,epoch:epoch+1},"current");
        finish({ok:true,draft:active.draft,epoch:epoch+1,previous:active.owner});return;
      }
      if(active.owner!==owner){finish({ok:false});return;}
      if(type==="demo.write" && draft.id===id){
        store.put({...active,revision:active.revision+1,draft},"current");
      }else if(type==="demo.save"){
        if(!active.draft.steps.length || active.draft.state!=="review"){finish({ok:false});return;}
        const {steps,task}=active.draft;
        tx.objectStore("pending").add({schema:"nn-browser.demonstration.v1",actor:"human",origin:"extension",
          id,task,createdAt:Date.now(),steps,userConfirmed:true,trainingApproved:false,truth:"unknown"} satisfies Demonstration);
        store.delete("current");
      }else{finish({ok:false});return;}
      finish({ok:true});
    };
  });
}
