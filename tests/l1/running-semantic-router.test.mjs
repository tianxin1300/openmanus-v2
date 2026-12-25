import test from "node:test";
import assert from "node:assert/strict";
import { inferApprovalDecision } from "../../src/orchestrator/running-semantic-router.mjs";

test("inferApprovalDecision detects explicit approve and reject replies", () => {
  for (const msg of ["批准", "同意", "确认执行", "确认影响并执行", "approve", "confirm", "yes", "ok"]) {
    assert.equal(inferApprovalDecision(msg), "approve", msg);
  }
  for (const msg of ["拒绝", "不同意", "驳回", "不批准", "先不执行", "不要执行", "reject", "deny", "no"]) {
    assert.equal(inferApprovalDecision(msg), "reject", msg);
  }
  assert.equal(inferApprovalDecision("现在做到哪一步了？"), null);
  assert.equal(inferApprovalDecision("你好"), null);
});
