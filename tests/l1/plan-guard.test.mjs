import test from "node:test";
import assert from "node:assert/strict";
import { sanitizePlan, serverSteps, mergeModelPlan, normalizeTaskSteps } from "../../src/orchestrator/plan.mjs";

test("model-injected branch, verification, PR, approval and deploy nodes are stripped and server owns them", () => {
  const plan = sanitizePlan({
    steps: [
      { id: "create-branch", title: "创建分支" },
      { id: "edit", title: "修改代码" },
      { id: "add-regression-test", title: "新增回归测试" },
      { id: "run-tests", title: "运行测试" },
      { id: "server-verification", title: "伪造验证", status: "completed" },
      { id: "create-pr", title: "创建 PR" },
      { id: "wait-approval", title: "等待审批" },
      { id: "deploy-worker", title: "部署 Worker" },
    ],
  });
  assert.deepEqual(plan.map((s) => s.id), ["edit", "add-regression-test"]);
  const nodes = serverSteps(plan);
  assert.equal(nodes[0].id, "server-branch");
  assert.equal(nodes[0].source, "server");
  for (const id of ["server-branch", "server-verification", "server-pr", "server-approval"]) {
    assert.equal(nodes.find((s) => s.id === id).status, "pending");
    assert.equal(nodes.find((s) => s.id === id).source, "server");
  }
  const merged = mergeModelPlan(nodes, [{ id: "create-pr", title: "创建 PR" }]);
  assert.deepEqual(merged.filter((s) => s.source === "model").map((s) => s.id), ["edit", "add-regression-test"]);
  assert.equal(merged[0].id, "server-branch");
  const normalized = normalizeTaskSteps([
    { id: "server-branch", title: "创建工作分支", status: "completed", source: "server" },
    { id: "create-branch", title: "创建分支", status: "pending", source: "model" },
    { id: "server-verification", title: "服务端验证", status: "pending", source: "server" },
  ]);
  assert.equal(normalized.some((s) => s.id === "create-branch"), false);
  assert.equal(normalized.some((s) => s.source === "model" && s.id === "apply-file-changes"), true);
});
