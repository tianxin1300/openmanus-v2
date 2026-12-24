import test from "node:test";
import assert from "node:assert/strict";
import { createExecutionEnvelope } from "../../src/contracts/v1/execution-context.mjs";
import { assertPolicyBinding } from "../../src/policy/index.mjs";

const REPO_A = "tianxin1300/openmanus-v2";
const REPO_B = "other-org/other-repo";

test("P0-3: assertPolicyBinding enforces user, valid repo/ref, ALLOW decision, and strict scope match", () => {
  const ctx = createExecutionEnvelope({ user: "user-a", repo: REPO_A, ref: "main", taskId: "t1" });
  const allow = { allowed: true, decision: "ALLOW", reason: "policy_checks_passed" };

  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t1" } }).ok, true);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: "bad", ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "bad..ref", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-b", repo: REPO_A, ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_B, ref: "main", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "other", task: "t1" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: allow, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t2" } }).ok, false);
  assert.equal(assertPolicyBinding({ context: ctx, policyDecision: { allowed: false, decision: "DENY", reason: "nope" }, scope: { principal: "user-a", repo: REPO_A, ref: "main", task: "t1" } }).ok, false);
});
