const reserved=new Set(["verification","verify","pr","pull-request","approval","awaiting-approval","server-verification","server-pr","server-approval"]);
export function sanitizePlan(raw) {
  const input=Array.isArray(raw)?raw:raw?.steps;
  if(!Array.isArray(input)) throw new Error("model_plan_must_be_array");
  return input.slice(0,10).filter((s)=>s&&typeof s.id==="string"&&typeof s.title==="string"&&!reserved.has(s.id.toLowerCase())&&!reserved.has(String(s.kind||"").toLowerCase()))
    .map((s,i)=>({id:s.id.slice(0,48),title:s.title.slice(0,120),status:i?"pending":"in_progress",source:"model"}));
}
export function serverSteps(modelSteps) {
  return [...modelSteps,{id:"server-verification",title:"服务端验证",status:"pending",source:"server"},
    {id:"server-pr",title:"创建 Pull Request",status:"pending",source:"server"},
    {id:"server-approval",title:"等待审批",status:"pending",source:"server"}];
}
export function mergeModelPlan(current,proposed) {
  const done=new Set(current.filter((s)=>s.source==="model"&&s.status==="completed").map((s)=>s.id));
  return [...sanitizePlan(proposed).map((s)=>({...s,status:done.has(s.id)?"completed":s.status})),...current.filter((s)=>s.source==="server")];
}
