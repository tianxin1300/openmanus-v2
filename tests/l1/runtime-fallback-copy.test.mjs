import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildStatusSummaryText } from "../../frontend/js/task-actions.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";

test("chat UI does not synthesize generic task acknowledgement receipts", async () => {
  const app = await readFile(new URL("../../frontend/js/app.mjs", import.meta.url), "utf8");
  const actions = await readFile(new URL("../../frontend/js/task-actions.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(app, /任务消息已处理|任务状态已更新/);
  assert.doesNotMatch(actions, /任务状态已更新，请查看当前步骤和文件改动/);
  assert.match(app, /if \(typeof result\.reply === "string" && result\.reply\.trim\(\)\)/);
  assert.match(actions, /const summary = buildStatusSummaryText\(latest\);/);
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
