import test from "node:test";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { completeWithStepHeartbeat, withStepHeartbeat } from "../../src/orchestrator/step-heartbeat.mjs";

test("entry planning and runner file discovery both persist shared step heartbeats", async () => {
  const [entry, runner] = await Promise.all([
    readFile(new URL("../../src/orchestrator/entry.mjs", import.meta.url), "utf8"),
    readFile(new URL("../../src/orchestrator/runner.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(entry, /completeWithStepHeartbeat\(/);
  assert.match(entry, /updateTaskRecord\(env, task, null, patch\)/);
  assert.match(entry, /getTaskRecord\(env, user\.userId, repo, id\)/);
  assert.match(runner, /completeWithStepHeartbeat\(/);
  assert.match(runner, /step: "发现当前步骤所需文件"/);
  assert.match(runner, /save: \(patch\) => save\(env, task, "EXECUTING", patch\)/);
});

test("step heartbeat persists progress while a model call is pending and enforces its timeout", async () => {
  let saves = 0;
  const task = { status: "EXECUTING" };
  await assert.rejects(withStepHeartbeat({
    task, step: "修改文件", intervalMs: 5, timeoutMs: 25,
    read: async () => ({ status: "EXECUTING" }),
    save: async (patch) => { saves += 1; return { ...task, ...patch }; },
  }, (signal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  })), /step_timeout/);
  assert.ok(saves >= 1);
});

test("step heartbeat aborts immediately when the persisted task is cancelled", async () => {
  let reads = 0;
  await assert.rejects(withStepHeartbeat({
    task: { status: "EXECUTING" }, step: "写作", intervalMs: 5, timeoutMs: 100,
    read: async () => ({ status: ++reads > 1 ? "CANCELLED" : "EXECUTING" }),
    save: async () => ({}),
  }, (signal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  })), /task_cancelled/);
});

test("timed-out provider calls retry once with provider/key switching", async () => {
  const calls = [];
  const provider = {
    async complete(messages, options) {
      calls.push(options.switchProviderOrKey);
      if (calls.length === 1) throw new Error("provider_timeout");
      return "recovered";
    },
  };
  const result = await completeWithStepHeartbeat({
    task: { status: "EXECUTING" }, step: "实现功能", provider, messages: [],
    timeoutMs: 50, intervalMs: 5,
    read: async () => ({ status: "EXECUTING" }), save: async () => ({}),
  });
  assert.equal(result, "recovered");
  assert.deepEqual(calls, [false, true]);
});
