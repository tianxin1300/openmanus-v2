const reserved=new Set(["verification","verify","pr","pull-request","approval","awaiting-approval","server-verification","server-pr","server-approval"]);
export function sanitizePlan(raw) {
  const input=Array.isArray(raw)?raw:raw?.steps;
  if(!Array.isArray(input)) throw new Error("model_plan_must_be_array");
  const seen=new Set(),steps=[];
  for(const item of input) {
    if(!item||typeof item.id!=="string"||typeof item.title!=="string") continue;
    const id=item.id.trim().slice(0,48),normalized=id.toLowerCase();
    if(!/^[a-z0-9][a-z0-9._-]*$/.test(id)||reserved.has(normalized)||seen.has(normalized)) continue;
    seen.add(normalized);
    steps.push({id,title:item.title.trim().slice(0,120),status:"pending",source:"model"});
    if(steps.length===10) break;
  }
  if(!steps.length) throw new Error("model_plan_has_no_usable_steps");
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
