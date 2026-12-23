export function taskObjectKey(userId,repo,taskId) { return userId+"\u0000"+repo+"\u0000"+taskId; }
function stubFor(env,userId,repo,taskId) { return env.TASKS.get(env.TASKS.idFromName(taskObjectKey(userId,repo,taskId))); }
export async function createTaskRecord(env,task) {
  const response=await stubFor(env,task.userId,task.repo,task.taskId).fetch("https://task.internal/create",{method:"POST",body:JSON.stringify(task)});
  if(!response.ok) throw new Error("task_create_http_"+response.status);
  return response.json();
}
export async function scheduleTask(env,task) {
  const response=await stubFor(env,task.userId,task.repo,task.taskId).fetch("https://task.internal/start",{method:"POST"});
  if(!response.ok) throw new Error("task_schedule_http_"+response.status);
}
export async function getTaskRecord(env,userId,repo,taskId) {
  return (await stubFor(env,userId,repo,taskId).fetch("https://task.internal/read")).json();
}
export async function updateTaskRecord(env,task,status=null,patch={}) {
  const stub=stubFor(env,task.userId,task.repo,task.taskId);
  for(let attempt=0;attempt<5;attempt++) {
    const current=await (await stub.fetch("https://task.internal/read")).json();
    if(!current) throw new Error("task_not_found");
    if(current.status==="CANCELLED"&&status!=="CANCELLED"&&status!==null) throw new Error("task_cancelled");
    const response=await stub.fetch("https://task.internal/update",{method:"POST",body:JSON.stringify({taskId:task.taskId,expectedVersion:current.version,status,patch})});
    if(response.ok) { const next=await response.json(); Object.assign(task,next); return next; }
    if(response.status!==409) throw new Error("task_update_http_"+response.status);
  }
  throw new Error("task_update_conflict");
}
