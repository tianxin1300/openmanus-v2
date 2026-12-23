import {api} from "./api.mjs";
import {renderProgress} from "./progress.mjs";
import {showDiff} from "./diff.mjs";
const $=(s)=>document.querySelector(s),conversation=$("#conversation"),panel=$("#progress-panel"),input=$("#message");
let currentTask=null,expanded=false,pollController=null;
function bubble(role,content) { const el=document.createElement("div"); el.className="bubble "+role; el.textContent=content; conversation.append(el); conversation.scrollTop=conversation.scrollHeight; }
function repo() { return $("#repo").value.trim(); }
function paint(task) { currentTask=task; panel.hidden=false; renderProgress(panel,task,expanded); }
async function poll(id,repository) {
  pollController?.abort(); pollController=new AbortController();
  while(!pollController.signal.aborted) {
    try { const task=await api.task(id,repository); paint(task); if(["AWAITING_APPROVAL","DELIVERED","FAILED","BLOCKED","CANCELLED","TIMED_OUT"].includes(task.status)) break; }
    catch(error) { bubble("assistant","状态读取失败："+error.message); break; }
    await new Promise((resolve)=>setTimeout(resolve,1600));
  }
}
$("#composer").addEventListener("submit",async(event)=>{
  event.preventDefault(); const message=input.value.trim(); if(!message) return;
  input.value=""; bubble("user",message);
  const active=currentTask&&!["AWAITING_APPROVAL","DELIVERED","FAILED","CANCELLED","TIMED_OUT"].includes(currentTask.status);
  try {
    const result=await api.chat(message,repo(),active?currentTask.taskId:null);
    if(result.kind==="chat") bubble("assistant",result.reply||"收到。");
    else if(result.taskId&&(!currentTask||result.taskId!==currentTask.taskId)) {
      bubble("assistant","已接收任务 "+result.taskId); const task={...result,repo:repo()}; paint(task);
      const params=new URLSearchParams(location.search); params.set("repo",repo()); params.set("taskId",result.taskId); history.replaceState(null,"","?"+params);
      poll(result.taskId,repo());
    } else bubble("assistant","已将补充指令加入当前任务。");
  } catch(error) { bubble("assistant","请求失败："+error.message); }
});
input.addEventListener("keydown",(event)=>{if(event.key==="Enter"&&!event.shiftKey){event.preventDefault();$("#composer").requestSubmit();}});
$("#expand-progress").addEventListener("click",()=>{expanded=!expanded;if(currentTask)renderProgress(panel,currentTask,expanded);});
$("#cancel-task").addEventListener("click",async()=>{
  if(!currentTask)return;
  try{const result=await api.cancel(currentTask.taskId,currentTask.repo);pollController?.abort();bubble("assistant","取消请求："+result.status);paint(await api.task(currentTask.taskId,currentTask.repo));}
  catch(error){bubble("assistant","取消失败："+error.message);}
});
$("#show-diff").addEventListener("click",async()=>{try{showDiff($("#diff-dialog"),await api.diff(currentTask.taskId,currentTask.repo));}catch(error){bubble("assistant","Diff 读取失败："+error.message);}});
$("#close-diff").addEventListener("click",()=>$("#diff-dialog").close());
$("#approve-task").addEventListener("click",async()=>{
  if(!currentTask||!confirm("确认批准此 PR？此操作不会合并或部署。"))return;
  try{const result=await api.approve(currentTask.taskId,currentTask.repo);bubble("assistant","审批已记录："+result.status+"。合并和部署仍需单独授权。");paint(await api.task(currentTask.taskId,currentTask.repo));}
  catch(error){bubble("assistant","审批失败："+error.message);}
});
const fixture=new URLSearchParams(location.search).get("fixture");
if(fixture) {
  const awaiting=fixture==="awaiting-approval"||fixture==="diff";
  const task={taskId:"task-fixture-v2-20261223",repo:"tianxin1300/openmanus-v2",status:awaiting?"AWAITING_APPROVAL":"RUNNING",prUrl:"https://github.com/tianxin1300/openmanus-v2/pull/1",steps:[
    {title:"理解需求并生成动态计划",status:"completed"},
    {title:"检查项目结构与现有实现",status:"completed"},
    {title:"实施代码修改",status:awaiting?"completed":"in_progress"},
    {title:"运行自动化验证",status:awaiting?"completed":"pending"},
    {title:"创建交付 PR",status:awaiting?"completed":"pending"},
    {title:"等待用户审批",status:awaiting?"in_progress":"pending"}
  ]};
  $("#repo").value=task.repo;
  $("#session-state").textContent="UI 验收夹具";
  $(".welcome")?.remove();
  bubble("user","请完成 V2 聊天执行链的第一版交付，并在验证通过后创建 PR。");
  bubble("assistant","任务已进入 "+task.status+"。已完成代码修改、自动化验证并创建交付 PR，当前等待用户审批。\n"+task.prUrl+"\n此页面为 CI 截图夹具，不会调用后端或执行真实写入。");
  expanded=true;
  paint(task);
  $("#message").disabled=true; $("#send").disabled=true; $("#cancel-task").disabled=true; $("#approve-task").disabled=true;
  if(fixture==="diff") showDiff($("#diff-dialog"),{diff:[{status:"modified",path:"src/orchestrator/runner.mjs",before:"const task = await store.get(taskId);\nreturn task;",after:"const task = await store.get(taskId);\nawait audit.append(taskId, { type: \"task.restored\" });\nreturn task;"}]});
} else {
  try {
    const session=await api.session(); $("#session-state").textContent=session.user.email||"已登录";
    const params=new URLSearchParams(location.search),id=params.get("taskId"),repository=params.get("repo");
    if(id&&repository){$("#repo").value=repository;const task=await api.task(id,repository);paint(task);if(!["AWAITING_APPROVAL","DELIVERED","FAILED","CANCELLED","TIMED_OUT"].includes(task.status))poll(id,repository);}
  } catch { $("#session-state").textContent="Cloudflare Access 登录"; }
}
