import { demonstrationStore } from "./demo-store.js";
import { stepTitle } from "./demonstration.js";

const main=document.querySelector("main")!;
const tasks={unspecified:"未指定任务",search:"搜索",browse:"浏览"};
async function load(){
  const records=await demonstrationStore("list");
  if(!records.length) main.textContent="暂无已保存的示范。";
  for(const row of records.sort((a,b)=>b.createdAt-a.createdAt)){
    const card=document.createElement("article");
    const time=document.createElement("time");
    time.textContent=new Date(row.createdAt).toLocaleString();
    const details=document.createElement("details");
    const summary=document.createElement("summary");
    summary.textContent=tasks[row.task]+" · "+row.steps.length+" 步 · 待分析";
    const list=document.createElement("ol");
    for(const step of row.steps){
      const li=document.createElement("li");
      li.textContent="页"+(step.pageRef??1)+" / 段"+step.segment+" · "+stepTitle(step)+(step.markedError?" · 已标错":"");
      list.append(li);
    }
    details.append(summary,list);
    const download=document.createElement("a");
    download.textContent="导出 JSON";
    download.download="demo-"+row.id+".json";
    download.href=URL.createObjectURL(new Blob([JSON.stringify(row)],{type:"application/json"}));
    const remove=document.createElement("button");
    remove.textContent="删除";
    remove.onclick=async()=>{
      if(!confirm("删除本地示范？已导出的文件不受影响。")) return;
      try{
        await demonstrationStore("delete",row);
        URL.revokeObjectURL(download.href);card.remove();
        if(!main.children.length) main.textContent="暂无已保存的示范。";
      }catch{remove.textContent="删除失败，请重试";}
    };
    card.append(time,details,download,remove);main.append(card);
  }
}
load().catch(()=>{main.textContent="读取示范库失败，请重新打开。";});
