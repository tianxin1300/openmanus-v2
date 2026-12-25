import test from "node:test";
import assert from "node:assert/strict";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { updateTaskRecord } from "../../src/workflow/task-store.mjs";

test("concurrent append-only chat turns survive task version conflicts without overwriting each other", async () => {
  const values = new Map();
  const storage = {
    get: async (key) => values.has(key) ? structuredClone(values.get(key)) : undefined,
    put: async (key, value) => values.set(key, structuredClone(value)),
    setAlarm: async () => {},
  };
  const env = {};
  const record = new TaskRecord({ storage }, env);
  await record.fetch(new Request("https://task.internal/create", {
    method: "POST",
    body: JSON.stringify({
      taskId: "task-concurrent-chat", userId: "user-1", repo: "org-a/repo-a",
      status: "EXECUTING", version: 1,
      messages: [{ role: "user", content: "原始消息", at: "2026-01-01T00:00:00.000Z" }],
    }),
  }));
  let initialReads = 0, releaseReads;
  const gate = new Promise((resolve) => { releaseReads = resolve; });
  let queue = Promise.resolve();
  const stub = {
    fetch(input, init) {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname.endsWith("/read")) {
        if (initialReads < 2) { initialReads += 1; if (initialReads === 2) releaseReads(); return gate.then(() => record.fetch(request)); }
        return record.fetch(request);
      }
      const run = queue.then(() => record.fetch(request));
      queue = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  env.TASKS = { idFromName: (key) => key, get: () => stub };
  const base = await (await record.fetch(new Request("https://task.internal/read"))).json();
  const left = structuredClone(base), right = structuredClone(base);
  const at = "2026-01-01T00:00:01.000Z";
  await Promise.all([
    updateTaskRecord(env, left, null, { messages: [...left.messages, { role: "user", content: "并发消息 A", at }] }),
    updateTaskRecord(env, right, null, { messages: [...right.messages, { role: "user", content: "并发消息 B", at: "2026-01-01T00:00:02.000Z" }] }),
  ]);
  const saved = await (await record.fetch(new Request("https://task.internal/read"))).json();
  assert.deepEqual(saved.messages.map((message) => message.content), ["原始消息", "并发消息 A", "并发消息 B"]);
  assert.equal(saved.version, 3);
});
