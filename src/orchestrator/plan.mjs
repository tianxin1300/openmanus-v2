const reserved=new Set(["verification","verify","pr","pull-request","approval","awaiting-approval","server-verification","server-pr","server-approval"]);
function normalizeStepId(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9._-]+/g,"-").replace(/^[._-]+|[._-]+$/g,"").slice(0,48).replace(/[._-]+$/g,"");
}
function summarizeRawPlan(raw) {
  try {
    const text=JSON.stringify(raw);
    return (typeof text==="string"?text:String(raw)).slice(0,240);
  } catch {
    return String(raw).slice(0,240);
  }
}
export function sanitizePlan(raw) {
  const input=Array.isArray(raw)?raw:raw?.steps;
  if(!Array.isArray(input)) throw new Error("model_plan_must_be_array:"+summarizeRawPlan(raw));
  const seen=new Set(),steps=[];
  for(const item of input) {
    if(!item||typeof item.id!=="string"||typeof item.title!=="string") continue;
    const rawNormalized=item.id.trim().toLowerCase();
    const id=normalizeStepId(item.id);
    if(!id||reserved.has(rawNormalized)||reserved.has(id)||seen.has(id)) continue;
    const title=item.title.trim().slice(0,120);
    if(!title) continue;
    seen.add(id);
    steps.push({id,title,status:"pending",source:"model"});
    if(steps.length===10) break;
  }
  if(!steps.length) throw new Error("model_plan_has_no_usable_steps:"+summarizeRawPlan(raw));
  return steps;
}
export function serverSteps(modelSteps) {
  const steps=modelSteps.map((s,i)=>({...s,status:i===0?"in_progress":"pending"}));
  return [...steps,{id:"server-verification",title:"服务端验证",status:"pending",source:"server"},
    {id:"server-pr",title:"创建 Pull Request",status:"pending",source:"server"},
    {id:"server-approval",title:"等待审批",status:"pending",source:"server"}];
}
export function mergeModelPlan(current,proposed) {
  const old=new Map(current.filter((s)=>s.source==="model").map((s)=>[s.id,s]));
  const next=sanitizePlan(proposed);
  return [...next.map((s)=>({...s,status:old.get(s.id)?.status==="completed"?"completed":old.get(s.id)?.status==="in_progress"?"in_progress":"pending"})),...current.filter((s)=>s.source==="server")];
}
