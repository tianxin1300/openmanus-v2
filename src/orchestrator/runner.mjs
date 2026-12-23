import {getBranch,createBranch,patchFiles,waitForChecks,createPullRequest} from "../tools/github.mjs";
import {updateTaskRecord,getTaskRecord} from "../workflow/task-store.mjs";
import {auditFor} from "../audit/index.mjs";
import {mergeModelPlan} from "./plan.mjs";
async function save(env,task,status,patch={}) { return updateTaskRecord(env,task,status,patch); }
async function audit(env,task,type,payload) {
  await auditFor(env,task).write({eventId:crypto.randomUUID(),type,occurredAt:new Date().toISOString(),tenantId:task.userId,taskId:task.taskId,correlationId:task.correlationId,schemaVersion:"v1",payload});
}
async function checkCancel(env,task) {
  const current=await getTaskRecord(env,task.userId,task.repo,task.taskId);
  if(!current||current.status==="CANCELLED") throw new Error("task_cancelled");
  Object.assign(task,current);
}
export async function executeCodeTask(env,task,provider) {
  try {
    await audit(env,task,"task.planning.started",{});
    await save(env,task,"PLANNED");
    const generated=JSON.parse(await provider.complete([
      {role:"system",content:"You are a repository coding agent. Return JSON {steps:[{id,title}],patches:[{action:'create'|'patch',path,content?,search?,replace?}],summary}. Existing files use exact unique search/replace. No secrets, no CI/security weakening. Files <=500 lines. Never emit verification/PR/approval nodes."},
      {role:"user",content:task.instruction},
    ]));
    task.steps=mergeModelPlan(task.steps,generated.steps||[]);
    await audit(env,task,"task.plan.authorized",{modelSteps:task.steps.filter((s)=>s.source==="model").length});
    await save(env,task,"AUTHORIZED",{steps:task.steps});
    await checkCancel(env,task);
    const base=await getBranch(env,task.repo,"main"),branch="code/task-"+task.taskId.slice(0,12);
    await audit(env,task,"git.branch.create.requested",{branch,baseSha:base.commit.sha});
    await createBranch(env,task.repo,branch,base.commit.sha);
    await save(env,task,"ASSIGNED",{branch,baseSha:base.commit.sha});
    await save(env,task,"EXECUTING");
    await checkCancel(env,task);
    const latest=await getTaskRecord(env,task.userId,task.repo,task.taskId);
    const feedback=(latest.messages||[]).slice(1).map((m)=>m.content).join("\n");
    const plan=feedback?JSON.parse(await provider.complete([
      {role:"system",content:"Revise patch plan using user corrections. Return JSON {patches:[{action:'create'|'patch',path,content?,search?,replace?}],summary}. Never add server-owned steps."},
      {role:"user",content:"Original: "+task.instruction+"\nCorrections: "+feedback+"\nPrevious: "+JSON.stringify(generated.patches||[])},
    ])):generated;
    const patches=(plan.patches||[]).slice(0,20);
    if(!patches.length) throw new Error("model_returned_no_file_patches");
    await audit(env,task,"git.patch.requested",{paths:patches.map((p)=>p.path)});
    const result=await patchFiles(env,task.repo,base.commit.sha,branch,patches);
    const verifyNode=task.steps.find((s)=>s.id==="server-verification");
    task.steps=task.steps.map((s)=>s.source==="model"?{...s,status:"completed"}:s.id===verifyNode.id?{...s,status:"in_progress"}:s);
    await audit(env,task,"task.files.committed",{headSha:result.headSha,paths:result.changes.map((x)=>x.path)});
    await save(env,task,"VERIFYING",{headSha:result.headSha,diff:result.changes,summary:plan.summary||generated.summary||"",steps:task.steps});
    const ci=await waitForChecks(env,task.repo,result.headSha);
    const verify={...task.steps.find((s)=>s.id==="server-verification"),status:"completed",evidence:{headSha:result.headSha,runUrl:ci.runUrl,conclusion:"success"}};
    task.steps=task.steps.map((s)=>s.id===verify.id?verify:s);
    await audit(env,task,"task.verification.passed",{headSha:result.headSha,runId:ci.runId});
    await save(env,task,"VERIFYING",{steps:task.steps,ci});
    await checkCancel(env,task);
    const prNode={...task.steps.find((s)=>s.id==="server-pr"),status:"in_progress"};
    task.steps=task.steps.map((s)=>s.id===prNode.id?prNode:s);
    await save(env,task,"VERIFYING",{steps:task.steps});
    await audit(env,task,"git.pr.create.requested",{branch,headSha:result.headSha});
    const artifacts=ci.artifacts.map((a)=>"- ["+a.name+"]("+a.url+")").join("\n");
    const pr=await createPullRequest(env,task.repo,branch,"[V2 Task] "+task.instruction.slice(0,72),
      "Task: "+task.taskId+"\n\nSummary: "+(plan.summary||"Repository changes prepared.")+"\n\nHead SHA: "+result.headSha+"\n\nCI: "+ci.runUrl+"\n\nScreenshots:\n"+(artifacts||"Screenshot artifact missing.")+"\n\nStatus: awaiting_approval. Not merged. Not deployed.");
    const prStep={...task.steps.find((s)=>s.id==="server-pr"),status:"completed",evidence:{url:pr.html_url,number:pr.number}};
    const approval={...task.steps.find((s)=>s.id==="server-approval"),status:"in_progress"};
    task.steps=task.steps.map((s)=>s.id===prStep.id?prStep:s.id===approval.id?approval:s);
    await audit(env,task,"task.awaiting_approval",{prNumber:pr.number,headSha:result.headSha,runUrl:ci.runUrl});
    await save(env,task,"AWAITING_APPROVAL",{steps:task.steps,pr:{number:pr.number,url:pr.html_url},headSha:result.headSha,ci});
  } catch(error) {
    const message=error instanceof Error?error.message:String(error);
    if(message==="task_cancelled") return;
    try {
      const latest=await getTaskRecord(env,task.userId,task.repo,task.taskId);
      if(latest&& !["CANCELLED","FAILED"].includes(latest.status)) {
        await audit(env,latest,"task.failed",{error:message});
        const steps=latest.steps.map((s)=>s.status==="in_progress"?{...s,status:"failed",error:message}:s);
        await save(env,latest,"FAILED",{error:message,steps});
      }
    } catch { /* Preserve original failure; fail closed. */ }
  }
}
