import test from "node:test";
import assert from "node:assert/strict";
import {evaluatePolicy} from "../../src/policy/index.mjs";
test("missing identity, capability or resource scope defaults to deny",()=>{
  assert.equal(evaluatePolicy().decision,"DENY");
  assert.equal(evaluatePolicy({principal:{tenantId:"t",userId:"u",actorId:"a"},capability:"task:create",resource:{tenantId:"t",projectId:"r",resourceId:"x"}}).allowed,false);
});
