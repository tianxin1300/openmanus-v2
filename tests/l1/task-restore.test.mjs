import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  restoreTaskThread,
  notifyTaskTransition,
} from "../../frontend/js/task-actions.mjs";
import { formatTime } from "../../frontend/js/messages.mjs";
import { summarizeTask } from "../../src/workflow/task-store.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";

test("restore seeds notified state so SSE replay does not duplicate the terminal summary", () => {
  const notifiedStates = new Set();
  const out = [];
  const addMessage = (role, text, meta) => out.push({ role, text, meta });
  const task = {
    taskId: "t-seed", repo: "o/r", status: "DELIVERED", mergeSha: "a".repeat(40),
    pr: { number: 9, url: "https://example/pr/9" },
    messages: [{ role: "user", content: "做事", at: "2026-12-27T00:00:00.000Z", turnId: "turn-1", seq: 1 }],
  };
  restoreTaskThread({ task, notifiedStates, addMessage, api: {} });
  assert.equal(out.length, 2, "user message plus restored summary");
  assert.equal(notifiedStates.has("t-seed:DELIVERED"), true);
  notifyTaskTransition({ task, notifiedStates, addMessage, api: {} });
  assert.equal(out.length, 2, "replayed terminal status appends nothing");
  // Reopening re-renders from messages even though the marker is seeded.
  const reopened = [];
  restoreTaskThread({ task, notifiedStates, addMessage: (r, t, m) => reopened.push({ r, t, m }), api: {} });
  assert.equal(reopened.length, 2);
});

test("restore passes each message at/turnId, orders by seq, and never inherits task modelUsed", () => {
  const out = [];
  const rotation = { provider: "p", model: "new-model", rotation: { from: "old", to: "new-model", reason: "429" } };
  restoreTaskThread({
    task: {
      taskId: "chat-x", repo: "o/r", status: "CHAT", threadType: "chat", modelUsed: rotation,
      createdAt: "2026-12-27T00:00:00.000Z", updatedAt: "2026-12-27T09:00:00.000Z",
      messages: [
        { role: "assistant", content: "second reply", seq: 4, at: "2026-12-27T00:03:00.000Z", turnId: "t2", modelUsed: { provider: "p", model: "m2" } },
        { role: "user", content: "first ask", seq: 1, at: "2026-12-27T00:00:00.000Z", turnId: "t1" },
        { role: "assistant", content: "first reply", seq: 2, turnId: "t1" },
        { role: "user", content: "second ask", seq: 3, at: "2026-12-27T00:02:00.000Z", turnId: "t2" },
      ],
    },
    notifiedStates: new Set(),
    addMessage: (role, text, meta) => out.push({ role, text, meta }),
    api: {},
  });
  assert.deepEqual(out.map((m) => m.text), ["first ask", "first reply", "second ask", "second reply"]);
  assert.equal(out[2].meta.at, "2026-12-27T00:02:00.000Z", "non-first user keeps its own at");
  assert.equal(out[2].meta.turnId, "t2");
  assert.equal(out[1].meta.at, undefined, "missing at is not fabricated from task timestamps");
  assert.equal(out[1].meta.modelUsed, undefined, "old reply does not inherit task modelUsed/rotation");
  assert.equal(out[3].meta.modelUsed.model, "m2");
  assert.equal(formatTime(undefined), "");
  assert.equal(formatTime("not-a-date"), "");
});

test("restoreTaskThread re-renders multi-turn messages, PR, and diff even when task was previously notified", () => {
  const notifiedStates = new Set(["t-1:AWAITING_APPROVAL"]);
  const messages = [];
  let diffReady = null;
  const task = {
    taskId: "t-1",
    repo: "tianxin1300/openmanus-v2",
    status: "AWAITING_APPROVAL",
    instruction: "修复恢复",
    branch: "code/t-1",
    headSha: "a".repeat(40),
    pr: { number: 31, url: "https://github.com/tianxin1300/openmanus-v2/pull/31" },
    messages: [
      { role: "user", content: "修复恢复" },
      { role: "user", content: "补充：恢复全部消息和文件卡" },
    ],
    diff: [{ path: "frontend/js/home.mjs", status: "modified", additions: 2, deletions: 1 }],
    createdAt: "2026-12-23T10:00:00.000Z",
    updatedAt: "2026-12-23T10:05:00.000Z",
  };

  restoreTaskThread({
    task,
    notifiedStates,
    addMessage: (role, text, meta) => messages.push({ role, text, meta }),
    api: {},
    onDiffReady: (d) => { diffReady = d; },
  });

  assert.equal(messages.length, 3);
  assert.equal(messages[0].role, "user");
  assert.equal(messages[0].text, "修复恢复");
  assert.equal(messages[1].role, "user");
  assert.equal(messages[1].text, "补充：恢复全部消息和文件卡");
  assert.equal(messages[2].role, "assistant");
  assert.match(messages[2].text, /PR 待审批/);
  assert.match(messages[2].text, /pull\/31/);
  assert.equal(messages[2].meta.diff.length, 1);
  assert.equal(messages[2].meta.expandDiffCard, true);
  assert.equal(messages[2].meta.prStatuses[31], "awaiting");
  assert.equal(diffReady?.diff?.length, 1);
});

test("restoreTaskThread fetches api.diff when task.diff is missing on DELIVERED or AWAITING_APPROVAL", async () => {
  const notifiedStates = new Set();
  const messages = [];
  let diffCalls = 0;
  let readyPayload = null;
  const task = {
    taskId: "t-2",
    repo: "tianxin1300/openmanus-v2",
    status: "AWAITING_APPROVAL",
    instruction: "补拉 diff",
    pr: { number: 40, url: "https://github.com/tianxin1300/openmanus-v2/pull/40" },
    diff: [],
  };
  restoreTaskThread({
    task,
    notifiedStates,
    addMessage: (role, text, meta) => messages.push({ role, text, meta }),
    api: {
      diff: async (id, repo) => {
        diffCalls += 1;
        assert.equal(id, "t-2");
        assert.equal(repo, "tianxin1300/openmanus-v2");
        return { diff: [{ path: "src/index.mjs", status: "modified" }], branch: "code/t-2", headSha: "b".repeat(40) };
      },
    },
    onDiffReady: (d) => { readyPayload = d; },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(diffCalls, 1);
  assert.equal(readyPayload?.diff?.[0]?.path, "src/index.mjs");
  const assistant = messages.find((m) => m.role === "assistant");
  assert.equal(assistant?.meta?.diff?.[0]?.path, "src/index.mjs");
});

test("notifyTaskTransition renders DELIVERED without mergeSha, BLOCKED, TIMED_OUT, and PARTIALLY_DELIVERED", () => {
  const notified = new Set();
  const out = [];
  const addMessage = (role, text, meta) => out.push({ role, text, meta });
  notifyTaskTransition({ task: { taskId: "d1", status: "DELIVERED", pr: { number: 7, url: "https://example/pr/7" } }, notifiedStates: notified, addMessage });
  notifyTaskTransition({ task: { taskId: "b1", status: "BLOCKED", error: "approval missing" }, notifiedStates: notified, addMessage });
  notifyTaskTransition({ task: { taskId: "to1", status: "TIMED_OUT", error: "budget exceeded" }, notifiedStates: notified, addMessage });
  notifyTaskTransition({ task: { taskId: "p1", status: "PARTIALLY_DELIVERED", summary: "partial output" }, notifiedStates: notified, addMessage });
  assert.equal(out.length, 4);
  assert.match(out[0].text, /已完成/);
  assert.match(out[1].text, /已阻塞.*approval missing/);
  assert.match(out[2].text, /已超时.*budget exceeded/);
  assert.match(out[3].text, /(部分交付|Partially delivered).*partial output/);
});

test("summarizeTask preserves mergeSha, prMerged, and needsDeploy for home list rendering", () => {
  const summary = summarizeTask({
    taskId: "t-sum",
    repo: "tianxin1300/openmanus-v2",
    status: "DELIVERED",
    instruction: "test",
    mergeSha: "f".repeat(40),
    needsDeploy: true,
    pr: { number: 26, url: "https://github.com/tianxin1300/openmanus-v2/pull/26", merged: true },
  });
  assert.equal(summary.mergeSha, "f".repeat(40));
  assert.equal(summary.prMerged, true);
  assert.equal(summary.needsDeploy, true);
  assert.equal(summary.prNumber, 26);
});

test("TaskRecord index retains more than 60 historical tasks", async () => {
  const store = new Map();
  const state = {
    storage: {
      get: async (k) => store.get(k),
      put: async (k, v) => { store.set(k, v); },
      setAlarm: async () => {},
    },
  };
  const rec = new TaskRecord(state, {});
  for (let i = 0; i < 75; i++) {
    await rec.fetch(new Request("https://task.internal/index/upsert", {
      method: "POST",
      body: JSON.stringify({ taskId: "t-" + i, updatedAt: new Date(1700000000000 + i * 1000).toISOString() }),
    }));
  }
  const listed = await (await rec.fetch(new Request("https://task.internal/index/list"))).json();
  assert.equal(listed.tasks.length, 75);
});

test("home.mjs preserves tasks on API errors and never drops server-returned repos", async () => {
  const homeJs = await readFile(new URL("../../frontend/js/home.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(homeJs, /api\.tasks\(\)\.catch\(\(\)\s*=>\s*\(\{\s*tasks:\s*\[\]\s*\}\)\)/);
  assert.match(homeJs, /tasksLoadError/);
  assert.doesNotMatch(homeJs, /!allRepos\.includes\(t\.repo\)/);
  assert.match(homeJs, /conv-repo-subhead/);
});
