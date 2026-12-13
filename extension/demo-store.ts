import type { Demonstration } from "./demonstration.js";

// This module runs only in extension-owned contexts. Drafts never enter IDB.
export function demonstrationStore(
  action:"add"|"list"|"delete", record?:Demonstration
):Promise<Demonstration[]> {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open("nnanything-demonstrations",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("pending",{keyPath:"id"});
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>{
      const db=request.result;
      try {
        const tx=db.transaction("pending",action==="list"?"readonly":"readwrite");
        const store=tx.objectStore("pending");
        const rows=action==="list"?store.getAll():null;
        tx.oncomplete=()=>resolve(rows?.result??[]);
        tx.onabort=()=>reject(tx.error);
        if(action==="add" && record) store.add(record);
        if(action==="delete" && record) store.delete(record.id);
      }catch(error){reject(error);}
      finally{db.close();}
    };
  });
}
