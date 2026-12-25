import test from "node:test";
import assert from "node:assert/strict";
import { listTaskRecords } from "../../src/workflow/task-store.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";

test("task index HTTP 500 is surfaced as a human-readable service failure, not an empty task list", async () => {
  const env = {
    TASKS: {
      idFromName: (key) => key,
      get: () => ({ fetch: async () => new Response("internal error", { status: 500 }) }),
    },
  };
  await assert.rejects(() => listTaskRecords(env, "user-1", "org-a/repo-a"), /task_index_http_500/);
  const { humanMessage } = humanizeToolError("task_index_http_500", { repo: "org-a/repo-a" });
  assert.match(humanMessage, /任务历史索引暂时无法读取/);
  assert.match(humanMessage, /没有被删除或清空/);
});
