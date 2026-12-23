import {getProvider} from "../providers/index.mjs";
import {parseModelJson} from "../providers/keys.mjs";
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
function actor(user) { return {tenantId:user.userId,userId:user.userId,actorId:user.actorId,actorType:user.actorType,authnMethod:user.authnMethod,capabilitySet:["chat:send","task:create","task:read","task:approve","task:cancel","task:advance","audit:append","workflow:schedule","provider:invoke","github:read","github:branch:create","github:file:write","github:checks:read","github:pr:create","github:pr:merge"]}; }
function authorize(user,capability,resource) {
  return evaluatePolicy({principal:{...actor(user),resourceScope:resource},capability,resource});
}
async function audit(env,task,type,payload) {
  await auditFor(env,task).write({eventId:crypto.randomUUID(),type,occurredAt:new Date().toISOString(),tenantId:task.userId,taskId:task.taskId,correlationId:task.correlationId,schemaVersion:"v1",payload});
}
async function continueTask(body,env,user) {
  const resource={tenantId:user.userId,projectId:body.repo,resourceId:body.taskId};
  const decision=authorize(user,"chat:send",resource);
  const readDecision=authorize(user,"task:read",resource);
  if(!decision.allowed||!readDecision.allowed) return json({error:"policy_denied"},403);
  const task=await getTaskRecord(env,user.userId,body.repo,body.taskId);
  if(!task||task.userId!==user.userId||task.repo!==body.repo) return json({error:"task_not_found"},404);
  if(["AWAITING_APPROVAL","DELIVERED","FAILED","CANCELLED","TIMED_OUT"].includes(task.status)) return json({error:"task_not_active"},409);
  const auditDecision=authorize(user,"audit:append",resource);
  const advanceDecision=authorize(user,"task:advance",resource);
  if(!auditDecision.allowed||!advanceDecision.allowed) return json({error:"policy_denied"},403);
  await audit(env,task,"task.message.received",{messageLength:body.message.length});
  const next=await updateTaskRecord(env,task,null,{messages:[...(task.messages||[]),{role:"user",content:body.message}]});
  return json({kind:"work",taskId:task.taskId,status:next.status,accepted:true},202);
}
export async function handleChat(request,env,user) {
  const body=await readJson(request);
  if(typeof body.message!=="string"||!body.message.trim()) return json({error:"message_required"},400);
  const message=body.message.trim(),repo=typeof body.repo==="string"?body.repo:"";
  if(body.taskId) return continueTask({...body,repo,message},env,user);
  const chatId=crypto.randomUUID(),chatTask={taskId:"chat-"+chatId,userId:user.userId,repo:repo||"chat",correlationId:chatId};
  const resource={tenantId:user.userId,projectId:repo||"chat",resourceId:chatTask.taskId};
  const decision=authorize(user,"chat:send",resource);
  if(!decision.allowed) return json({error:"policy_denied",reason:decision.reason},403);
  const auditDecision=authorize(user,"audit:append",resource);
  if(!auditDecision.allowed) return json({error:"policy_denied",reason:auditDecision.reason},403);
  await audit(env,chatTask,"chat.message.received",{messageLength:message.length});
  const providerDecision=authorize(user,"provider:invoke",resource);
  if(!providerDecision.allowed) return json({error:"policy_denied",reason:providerDecision.reason},403);
  const provider=getProvider(env);
  const output=await provider.complete([{role:"system",content:"Classify message. JSON only {kind:'chat'|'work',reply?:string}. Work means a concrete repository code/test/docs/config change. Casual questions are chat."},{role:"user",content:message}]);
  let result;
  try { result=parseModelJson(output); } catch { throw new Error("provider_invalid_classification_json"); }
  if(result.kind!=="work") return json({kind:"chat",reply:result.reply||output});
  return startTask(message,repo,env,user,provider);
}
async function startTask(instruction,repo,env,user,provider) {
  if(!repoAllowed(repo,env)) return json({error:"repository_not_allowlisted"},403);
  const id=crypto.randomUUID().replace(/-/g,"");
  const task={taskId:id,userId:user.userId,repo,correlationId:crypto.randomUUID(),status:"RECEIVED",version:1,instruction,messages:[{role:"user",content:instruction}],steps:[],diff:[],branch:null,pr:null,error:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
  const resource={tenantId:user.userId,projectId:repo,resourceId:id};
  const decision=authorize(user,"task:create",resource);
  if(!decision.allowed) return json({error:"policy_denied",reason:decision.reason},403);
  task.executionContext=bindExecutionContext({
    principal:actor(user),task:{projectId:repo,taskId:id,correlationId:task.correlationId},
    authorization:{policyDecisionId:crypto.randomUUID(),capabilitySet:actor(user).capabilitySet,resourceScope:resource},
    control:{deadline:new Date(Date.now()+900000).toISOString(),budget:{maxModelCalls:16},idempotencyKey:crypto.randomUUID()},
    evidence:{traceId:crypto.randomUUID(),eventId:crypto.randomUUID(),evidenceRefs:[]},
  });
  const auditDecision=authorize(user,"audit:append",resource);
  if(!auditDecision.allowed) return json({error:"policy_denied",reason:auditDecision.reason},403);
  await audit(env,task,"task.received",{repo,contextVersion:"v1"});
  const providerDecision=authorize(user,"provider:invoke",resource);
  if(!providerDecision.allowed) return json({error:"policy_denied",reason:providerDecision.reason},403);
  const plan=parseModelJson(await provider.complete([{role:"system",content:"Return JSON {steps:[{id,title}]} using lowercase hyphenated slug ids (e.g. add-smoke-note). Make a concrete ordered implementation plan. Each step should be independently executable as a small code change. Never include verification, CI, PR, approval, merge or deployment steps."},{role:"user",content:instruction}]));
  task.steps=serverSteps(sanitizePlan(plan));
  await audit(env,task,"task.context_bound",{repo,contextVersion:"v1",modelStepCount:task.steps.filter((s)=>s.source==="model").length});
  await createTaskRecord(env,task);
  const advanceDecision=authorize(user,"task:advance",resource);
  if(!advanceDecision.allowed) return json({error:"policy_denied",reason:advanceDecision.reason},403);
  const modelUsed=provider.lastUsed||null;
  const bound=await updateTaskRecord(env,task,"CONTEXT_BOUND",{steps:task.steps,modelUsed,modelHistory:modelUsed?[modelUsed]:[]});
  const auditScheduleDecision=authorize(user,"audit:append",resource);
  if(!auditScheduleDecision.allowed) return json({error:"policy_denied",reason:auditScheduleDecision.reason},403);
  await audit(env,bound,"task.execution.scheduled",{});
  const scheduleDecision=authorize(user,"workflow:schedule",resource);
  if(!scheduleDecision.allowed) return json({error:"policy_denied",reason:scheduleDecision.reason},403);
  await scheduleTask(env,bound);
  return json({kind:"work",taskId:id,status:"CONTEXT_BOUND",steps:task.steps,modelUsed},202);
}
