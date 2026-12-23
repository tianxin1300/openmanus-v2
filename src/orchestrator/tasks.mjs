import {getTaskRecord,updateTaskRecord} from "../workflow/task-store.mjs";
import {evaluatePolicy} from "../policy/index.mjs";
import {auditFor} from "../audit/index.mjs";
import {json} from "../shared/http.mjs";
function authorize(user,capability,resource) {
  return evaluatePolicy({principal:{tenantId:user.userId,userId:user.userId,actorId:user.actorId,capabilitySet:[capability],resourceScope:resource},capability,resource});
}
async function owned(id,url,env,user,capability) {
  const repo=url.searchParams.get("repo")||"";
  if(!repo) return {error:json({error:"repo_required"},400)};
  const resource={tenantId:user.userId,projectId:repo,resourceId:id};
  const policy=authorize(user,capability,resource);
  if(!policy.allowed) return {error:json({error:"policy_denied"},403)};
  const task=await getTaskRecord(env,user.userId,repo,id);
  if(!task||task.userId!==user.userId||task.repo!==repo||task.taskId!==id) return {error:json({error:"task_not_found"},404)};
  return {task,repo,resource};
}
export async function readTask(id,url,env,user) { const r=await owned(id,url,env,user,"task:read"); return r.error||json(r.task); }
export async function readDiff(id,url,env,user) {
  const r=await owned(id,url,env,user,"task:read");
  return r.error||json({taskId:id,diff:r.task.diff||[],headSha:r.task.headSha,pr:r.task.pr});
}
export async function approveTask(id,url,env,user) {
  const r=await owned(id,url,env,user,"task:approve");
  if(r.error) return r.error;
  if(r.task.status!=="AWAITING_APPROVAL") return json({error:"task_not_awaiting_approval"},409);
  if(r.task.approvedAt) return json({error:"approval_already_recorded"},409);
  const auditDecision=authorize(user,"audit:append",r.resource);
  const advanceDecision=authorize(user,"task:advance",r.resource);
  if(!auditDecision.allowed||!advanceDecision.allowed) return json({error:"policy_denied"},403);
  const at=new Date().toISOString();
  await auditFor(env,r.task).write({eventId:crypto.randomUUID(),type:"task.approved",occurredAt:at,tenantId:user.userId,taskId:id,correlationId:r.task.correlationId,schemaVersion:"v1",payload:{prNumber:r.task.pr?.number}});
  const steps=r.task.steps.map((s)=>s.id==="server-approval"?{...s,status:"completed",evidence:{approvedBy:user.userId,at}}:s);
  const next=await updateTaskRecord(env,r.task,"AWAITING_APPROVAL",{approvedAt:at,approvedBy:user.userId,steps});
  return json({taskId:id,status:next.status,approved:true,message:"Approval recorded; merge and deployment remain separately authorized."});
}
export async function cancelTask(id,url,env,user) {
  const r=await owned(id,url,env,user,"task:cancel");
  if(r.error) return r.error;
  if(["AWAITING_APPROVAL","DELIVERED","FAILED","CANCELLED","TIMED_OUT"].includes(r.task.status)) return json({error:"task_not_cancellable"},409);
  const auditDecision=authorize(user,"audit:append",r.resource);
  const advanceDecision=authorize(user,"task:advance",r.resource);
  if(!auditDecision.allowed||!advanceDecision.allowed) return json({error:"policy_denied"},403);
  await auditFor(env,r.task).write({eventId:crypto.randomUUID(),type:"task.cancel.requested",occurredAt:new Date().toISOString(),tenantId:user.userId,taskId:id,correlationId:r.task.correlationId,schemaVersion:"v1",payload:{}});
  const next=await updateTaskRecord(env,r.task,"CANCELLED",{cancelRequestedAt:new Date().toISOString()});
  return json({taskId:id,status:next.status});
}
