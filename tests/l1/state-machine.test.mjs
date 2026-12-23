import test from "node:test";
import assert from "node:assert/strict";
import {assertTransition,canTransition} from "../../src/workflow/state-machine.mjs";
test("illegal workflow jumps and terminal transitions are rejected",()=>{
  assert.equal(canTransition("RECEIVED","DELIVERED"),false);
  assert.equal(canTransition("DELIVERED","EXECUTING"),false);
  assert.throws(()=>assertTransition("RECEIVED","DELIVERED"),/invalid_task_transition/);
});
