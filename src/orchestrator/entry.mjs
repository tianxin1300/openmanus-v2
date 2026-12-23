import {getProvider} from "../providers/index.mjs";
import {evaluatePolicy} from "../policy/index.mjs";
import {bindExecutionContext} from "../contracts/v1/execution-context.mjs";
import {createTaskRecord,scheduleTask,getTaskRecord,updateTaskRecord} from "../workflow/task-store.mjs";
import {auditFor} from "../audit/index.mjs";
import {json,readJson} from "../shared/http.mjs";
import {sanitizePlan,serverSteps} from "./plan.mjs";
function repoAllowed(repo,env) {
  const parts=(repo||"").split("/");
  return parts.length===2&&parts.every((part)=>/^[A-Za-z0-9_.-]+$/.test(part))&&(env.AUTH_ALLOWED_REPOS||"").split(",").map((x)=>x.trim()).includes(repo);
}
function actor(user) { return {tenantId:user.userId,userId:user.userId,actorId:user.actorId,actorType:user.actorType,authnMethod:user.authnMethod,capabilitySet:["chat:send","task:create","task:read","task:approve","task:cancel"]}; }
async function audit(env,task,type,payload) {
  await auditFor(env,task).write({eventId:crypto.randomUUID(),type,occurredAt:new Date().toISOString(),tenantId:task.userId,taskId:task.taskId,correlationId:task.correlationId,schemaVersion:"v1",payload});
}
async function continueTask(body,env,user) {
  const task=await getTaskRecord(env,user.userId,body.repo,body.taskId);
  if(!task||task.userId!==user.userId||task.repo!==body.repo) return json({error:"task_not_found"},404);
  if(["AWAITING_APPROVAL","DELIVERED","FAILED","CANCELLED","TIMED_OUT"].includes(task.status)) return json({error:"task_not_active"},409);
  const resource={tenantId:user.userId,projectId:task.repo,resourceId:task.taskId};
  const decision=evaluatePolicy({principal:{...actor(user),resourceScope:resource},capability:"chat:send",resource});
  if(!decision.allowed) return json({error:"policy_denied",reason:decision.reason},403);
  await audit(env,task,"task.message.received",{messageLength:body.message.length});
  const next=await updateTaskRecord(env,task,task.status,{messages:[...(task.messages||[]),{role:"user",content:body.message}]});
  return json({kind:"work",taskId:task.taskId,status:next.status,accepted:true},202);
}
export async function handleChat(request,env,user) {
  const body=await readJson(request);
  if(typeof body.message!=="string"||!body.message.trim()) return json({error:"message_required"},400);
  if(body.taskId) return continueTask({...body,message:body.message.trim()},env,user);
  const provider=getProvider(env);
  const output=await provider.complete([{role:"system",content:"Classify user message. JSON only {kind:'chat'|'work',reply?:string}. work means a concrete repository code/test/docs/config change; casual questions are chat."},{role:"user",content:body.message.trim()}]);
  const result=JSON.parse(output);
  if(result.kind!=="work") return json({kind:"chat",reply:result.reply||output});
  return startTask(body.message.trim(),body.repo,env,user,provider);
}
export async function handleTaskCreate(request,env,user) {
  const body=await readJson(request);
  if(typeof body.instruction!=="string"||!body.instruction.trim()) return json({error:"instruction_required"},400);
  return startTask(body.instruction.trim(),body.repo,env,user,getProvider(env));
}
async function startTask(instruction,repo,env,user,provider) {
  if(!repoAllowed(repo,env)) return json({error:"repository_not_allowlisted"},403);
  const id=crypto.randomUUID().replace(/-/g,"");
  const task={taskId:id,userId:user.userId,repo,correlationId:crypto.randomUUID(),status:"RECEIVED",version:1,instruction,messages:[{role:"user",content:instruction}],steps:[],diff:[],branch:null,pr:null,error:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  const resource={tenantId:user.userId,projectId:repo,resourceId:id};
  const decision=evaluatePolicy({principal:{...actor(user),resourceScope:resource},capability:"task:create",resource});
  if(!decision.allowed) return json({error:"policy_denied",reason:decision.reason},403);
  task.executionContext=bindExecutionContext({
    principal:actor(user),task:{projectId:repo,taskId:id,correlationId:task.correlationId},
    authorization:{policyDecisionId:crypto.randomUUID(),capabilitySet:actor(user).capabilitySet,resourceScope:resource},
    control:{deadline:new Date(Date.now()+900000).toISOString(),budget:{maxModelCalls:8},idempotencyKey:crypto.randomUUID()},
    evidence:{traceId:crypto.randomUUID(),eventId:crypto.randomUUID(),evidenceRefs:[]},
  });
  await audit(env,task,"task.received",{repo,contextVersion:"v1"});
  const plan=JSON.parse(await provider.complete([{role:"system",content:"Return JSON {steps:[{id,title}]}. Generate dynamic implementation steps only. Never include verification, PR, approval or server-owned steps."},{role:"user",content:instruction}]));
  task.steps=serverSteps(sanitizePlan(plan));
  await createTaskRecord(env,task);
  await audit(env,task,"task.context_bound",{repo,contextVersion:"v1"});
  const bound=await updateTaskRecord(env,task,"CONTEXT_BOUND",{steps:task.steps});
  await scheduleTask(env,bound);
  return json({kind:"work",taskId:id,status:"CONTEXT_BOUND",steps:task.steps},202);
}
