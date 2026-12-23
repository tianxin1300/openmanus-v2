import test from "node:test";
import assert from "node:assert/strict";
import {bindExecutionContext,validateExecutionContext} from "../../src/contracts/v1/execution-context.mjs";
test("client payload cannot replace server-authenticated identity",()=>{
  const trusted={
    principal:{tenantId:"tenant-a",userId:"user-a",actorId:"actor-a",actorType:"user",authnMethod:"access"},
    task:{projectId:"org/repo",taskId:"task-a",correlationId:"corr-a"},
    authorization:{policyDecisionId:"decision",capabilitySet:["task:create"],resourceScope:{tenantId:"tenant-a",projectId:"org/repo",resourceId:"task-a"}},
    control:{deadline:"2030-01-01T00:00:00Z",budget:{steps:10},idempotencyKey:"idem"},
    evidence:{traceId:"trace",eventId:"event",evidenceRefs:[]},
  };
  const forged={tenantId:"evil",userId:"root",actorId:"admin"};
  const context=bindExecutionContext(trusted,forged);
  assert.equal(context.identity.userId,"user-a");
  assert.equal(context.identity.tenantId,"tenant-a");
  assert.equal(validateExecutionContext(context).ok,true);
});
