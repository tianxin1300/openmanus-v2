import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildStatusSummaryText } from "../../frontend/js/task-actions.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";
import { api } from "../../frontend/js/api.mjs";

test("chat UI does not synthesize generic task acknowledgement receipts", async () => {
  const app = await readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");
  const actions = await readFile(new URL("../../frontend/js/task-actions.mjs", import.meta.url), "utf8");
  const entry = await readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(app, /任务消息已处理|任务状态已更新/);
  assert.doesNotMatch(actions, /任务状态已更新，请查看当前步骤和文件改动/);
  assert.match(entry, /const failure = humanizeToolError\(error\)/);
  assert.match(app, /if \(typeof result\.reply === "string" && result\.reply\.trim\(\)\)/);
  assert.match(actions, /let summary = buildStatusSummaryText\(latest\);/);
});

test("unknown and GitHub errors explain impact and recovery without showing machine codes", () => {
  const github = humanizeToolError("github_mcp_tool_failed:github_api_http_403");
  assert.match(github.humanMessage, /GitHub 拒绝了这次仓库操作/);
  assert.match(github.humanMessage, /没有确认写入成功/);
  assert.match(github.humanMessage, /检查 GitHub App/);
  assert.doesNotMatch(github.humanMessage, /github_mcp|http_403|错误代码/);
  const mixed = humanizeToolError("步骤「创建分支」失败：model_returned_no_patches_for_step:create-branch");
  assert.equal(mixed.machineCode, "model_returned_no_patches_for_step");
  assert.match(mixed.humanMessage, /模型没有生成可应用的文件修改/);
  assert.doesNotMatch(mixed.humanMessage, /model_returned_no_patches_for_step|create-branch/);
  const auditFailure = humanizeToolError("审计写入失败：audit_storage_http_500");
  assert.match(auditFailure.humanMessage, /审计记录暂时无法写入/);
  assert.doesNotMatch(auditFailure.humanMessage, /audit_storage_http_500/);
  const timeout = humanizeToolError("step_timeout");
  assert.match(timeout.humanMessage, /超过 60 秒/);
  assert.match(timeout.humanMessage, /尚未切换其他模型/);
  const switchedTimeout = humanizeToolError("step_timeout: 已尝试切换可用模型");
  assert.match(switchedTimeout.humanMessage, /已尝试切换可用模型/);
  const unknown = humanizeToolError("workspace_runner_internal_failure");
  assert.match(unknown.humanMessage, /这一步没能完成/);
  assert.match(unknown.humanMessage, /点重试可从失败步续跑/);
  assert.doesNotMatch(unknown.humanMessage, /审计记录|失败步骤/);
  assert.doesNotMatch(unknown.humanMessage, /workspace_runner_internal_failure/);
});

test("command failures, deployment denials and unknown task states stay human-readable", async () => {
  const command = await readFile(new URL("../../src/orchestrator/command-execution.mjs", import.meta.url), "utf8");
  const progress = await readFile(new URL("../../frontend/js/progress.mjs", import.meta.url), "utf8");
  const tasks = await readFile(new URL("../../src/orchestrator/tasks.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(command, /Actions Run/);
  assert.match(command, /humanizeToolError\(execution\.error/);
  assert.match(progress, /STATUS_LABELS\[status\] \|\| "处理中"/);
  assert.doesNotMatch(progress, /STATUS_LABELS\[status\] \|\| status/);
  assert.match(tasks, /没有申请这项任务生产部署的权限/);
  assert.doesNotMatch(tasks, /没有取消这项任务的权限/);
});

test("browser API converts machine-only and mixed backend errors into Chinese guidance", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "unrecognized_tool_failure" }), { status: 500, headers: { "content-type": "application/json" } });
    await assert.rejects(api.session(), (error) => {
      assert.match(error.message, /服务暂时无法完成请求/);
      assert.doesNotMatch(error.message, /unrecognized_tool_failure|http_500/);
      assert.equal(error.code, "unrecognized_tool_failure");
      return true;
    });
    globalThis.fetch = async () => new Response(JSON.stringify({ error: "model_returned_no_patches_for_step", message: "步骤失败：model_returned_no_patches_for_step" }), { status: 500, headers: { "content-type": "application/json" } });
    await assert.rejects(api.session(), (error) => {
      assert.match(error.message, /模型没有生成可应用的文件修改/);
      assert.doesNotMatch(error.message, /model_returned_no_patches_for_step/);
      return true;
    });
  } finally { globalThis.fetch = originalFetch; }
});

test("task cancellation receipt remains derived from the actual task state and changed paths", () => {
  const receipt = buildStatusSummaryText({
    status: "CANCELLED",
    branch: "code/runtime-intent-longdoc-unification",
    steps: [{ status: "completed" }, { status: "in_progress", title: "运行回归测试" }],
    diff: [{ path: "src/orchestrator/running-message.mjs" }],
    createdAt: "2026-12-25T10:00:00.000Z",
    updatedAt: "2026-12-25T10:02:00.000Z",
  });
  assert.match(receipt, /已完成 1 项/);
  assert.match(receipt, /运行回归测试/);
  assert.match(receipt, /code\/runtime-intent-longdoc-unification/);
  assert.match(receipt, /src\/orchestrator\/running-message\.mjs/);
});

test("task_cancelled and task_update_conflict never reach the UI as raw codes", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [code, pattern] of [
      ["task_cancelled", /任务已取消/],
      ["task_update_conflict", /任务状态刚刚被更新/],
    ]) {
      globalThis.fetch = async () => new Response(
        JSON.stringify({ error: code, message: code }),
        { status: 409, headers: { "content-type": "application/json" } },
      );
      await assert.rejects(api.task("t-1", "o/r"), (error) => {
        assert.match(error.message, pattern);
        assert.doesNotMatch(error.message, /task_cancelled|task_update_conflict/);
        assert.equal(error.code, code);
        return true;
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
