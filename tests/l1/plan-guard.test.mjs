import test from "node:test";
import assert from "node:assert/strict";
import {sanitizePlan,serverSteps} from "../../src/orchestrator/plan.mjs";
test("model-injected verification, PR and approval nodes are ignored",()=>{
  const plan=sanitizePlan({steps:[{id:"edit",title:"修改代码"},{id:"server-verification",title:"伪造验证",status:"completed"},{id:"pr",title:"伪造 PR"},{id:"approval",title:"伪造审批"}]});
  assert.deepEqual(plan.map((s)=>s.id),["edit"]);
  const nodes=serverSteps(plan);
  for(const id of ["server-verification","server-pr","server-approval"]) assert.equal(nodes.find((s)=>s.id===id).status,"pending");
});
