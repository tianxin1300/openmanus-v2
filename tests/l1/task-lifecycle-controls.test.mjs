import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, getTaskRecord, listTaskRecords } from "../../src/workflow/task-store.mjs";
import { cancelTask, deleteTask, clearFinishedTasks, readTask } from "../../src/orchestrator/tasks.mjs";
import { classifyStaleTask, reconcileStaleTask } from "../../src/orchestrator/stale-tasks.mjs";
import { resolveLiveBoundBranch, isBranchNotFoundError } from "../../src/orchestrator/branch-fallback.mjs";
import { raceWithCancel } from "../../src/orchestrator/cancel-race.mjs";
import { handleChat as handleChatEntry } from "../../src/orchestrator/entry.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
const handleChat = async (req, env, ...rest) => settleQueuedChat(env, await handleChatEntry(req, env, ...rest));
import { auditFor } from "../../src/audit/index.mjs";
import { createWorkSummary } from "../../frontend/js/task-panel.mjs";

const REPO = "tianxin1300/openmanus-v2";
const USER = {
  userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access",
  capabilitySet: ["chat:send", "task:read", "task:create", "task:approve", "task:advance", "task:cancel", "task:delete", "audit:append", "provider:invoke", "workspace:exec"],
};

function makeMemoryStorage() {
  const values = new Map();
  return {
    async get(k) { return values.has(k) ? structuredClone(values.get(k)) : undefined; },
    async put(k, v) { values.set(k, structuredClone(v)); },
    async delete(k) { return values.delete(k); },
    async list(opts = {}) {
      const prefix = opts.prefix || "";
      return new Map([...values.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)));
    },
    async setAlarm() {}, async deleteAlarm() {},
  };
}

function makeEnv(extra = {}) {
  const env = { ...githubAppTestBindings([REPO]), MCP_DISPATCH_TOKEN: "tok-test", AUTH_ALLOWED_REPOS: REPO, ...extra };
  const tasks = new Map(); const audits = new Map();
  env.TASKS = {
    idFromName: (k) => k,
    get(k) {
      if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeMemoryStorage() }, env));
      const rec = tasks.get(k);
      return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
    },
  };
  env.AUDIT = {
    idFromName: (k) => k,
    get(k) {
      if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeMemoryStorage() }));
      const rec = audits.get(k);
      return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
    },
  };
  return env;
}

async function withMockFetch(env, fn) {
  const prev = globalThis.fetch;
  globalThis.fetch = async (input, init) => env.GITHUB_APP_FETCH(input, init);
  try { return await fn(); } finally { globalThis.fetch = prev; }
}

function seedTask(overrides = {}) {
  const now = new Date().toISOString();
  return {
    taskId: "lc-task-1", userId: USER.userId, repo: REPO, status: "EXECUTING", version: 1,
    instruction: "lifecycle control probe", steps: [], messages: [],
    createdAt: now, updatedAt: now, ...overrides,
  };
}

const urlFor = (id, extra = "") => new URL(`https://app.test/api/tasks/${id}?repo=${encodeURIComponent(REPO)}${extra}`);

test("cancelTask lands running task in CANCELLED and writes audit", async () => {
  const env = makeEnv();
  const task = seedTask({ taskId: "lc-cancel-1" });
  await createTaskRecord(env, task);
  const res = await withMockFetch(env, () => cancelTask(task.taskId, urlFor(task.taskId), env, USER));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "CANCELLED");
  const saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(saved.status, "CANCELLED");
  const events = await auditFor(env, task).read();
  assert.ok(events.some((ev) => ev.type === "task.cancel.requested"));
});

test("deleteTask with stopFirst stops a running task then deletes it", async () => {
  const env = makeEnv();
  const task = seedTask({ taskId: "lc-stopdel-1" });
  await createTaskRecord(env, task);
  const blocked = await withMockFetch(env, () => deleteTask(task.taskId, urlFor(task.taskId), env, USER));
  assert.equal(blocked.status, 409);
  const res = await withMockFetch(env, () => deleteTask(task.taskId, urlFor(task.taskId, "&stopFirst=1"), env, USER));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.deleted, true);
  assert.equal(body.stoppedFirst, true);
  assert.equal(await getTaskRecord(env, USER.userId, REPO, task.taskId), null);
  const events = await auditFor(env, task).read();
  assert.ok(events.some((ev) => ev.type === "task.cancel.requested" && ev.payload?.reason === "delete_stop_first"));
  assert.ok(events.some((ev) => ev.type === "task.deleted"));
});

test("clearFinishedTasks deletes only terminal tasks and keeps running ones", async () => {
  const env = makeEnv();
  await createTaskRecord(env, seedTask({ taskId: "lc-clear-done", status: "DELIVERED" }));
  await createTaskRecord(env, seedTask({ taskId: "lc-clear-failed", status: "FAILED" }));
  await createTaskRecord(env, seedTask({ taskId: "lc-clear-run", status: "EXECUTING" }));
  const res = await withMockFetch(env, () => clearFinishedTasks(new URL(`https://app.test/api/tasks/clear-finished?repo=${encodeURIComponent(REPO)}`), env, USER));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.deleted, 2);
  assert.equal(await getTaskRecord(env, USER.userId, REPO, "lc-clear-done"), null);
  assert.equal(await getTaskRecord(env, USER.userId, REPO, "lc-clear-failed"), null);
  assert.ok(await getTaskRecord(env, USER.userId, REPO, "lc-clear-run"));
  assert.equal((await listTaskRecords(env, USER.userId, REPO)).length, 1);
});

test("stale EXECUTING task is recovered to FAILED with failed: stale error", async () => {
  const env = makeEnv();
  const longAgo = new Date(Date.now() - 206 * 60 * 1000).toISOString();
  const task = seedTask({ taskId: "lc-stale-1", status: "EXECUTING", createdAt: longAgo, updatedAt: longAgo, heartbeatAt: longAgo });
  await createTaskRecord(env, task);
  const verdict = classifyStaleTask(task);
  assert.ok(verdict);
  const { recovered, task: next } = await reconcileStaleTask(env, task);
  assert.equal(recovered, true);
  // 206 minutes exceeds the 60-minute runtime ceiling first.
  assert.equal(next.status, "TIMED_OUT");
  const saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(saved.status, "TIMED_OUT");
  assert.ok(saved.error.includes("超时"));
  const events = await auditFor(env, task).read();
  assert.ok(events.some((ev) => ev.type === "task.stale_recovered"));
});

test("stale task within runtime ceiling recovers to FAILED stale", async () => {
  const env = makeEnv();
  const now = Date.now();
  const task = seedTask({
    taskId: "lc-stale-2", status: "EXECUTING",
    createdAt: new Date(now - 20 * 60 * 1000).toISOString(),
    updatedAt: new Date(now - 16 * 60 * 1000).toISOString(),
  });
  await createTaskRecord(env, task);
  const { recovered, task: next } = await reconcileStaleTask(env, task);
  assert.equal(recovered, true);
  assert.equal(next.status, "FAILED");
  assert.ok(next.error.includes("failed: stale"));
});

test("readTask reconciles a zombie running task on load", async () => {
  const env = makeEnv();
  const now = Date.now();
  const task = seedTask({
    taskId: "lc-stale-read", status: "EXECUTING",
    createdAt: new Date(now - 20 * 60 * 1000).toISOString(),
    updatedAt: new Date(now - 16 * 60 * 1000).toISOString(),
  });
  await createTaskRecord(env, task);
  const res = await withMockFetch(env, () => readTask(task.taskId, urlFor(task.taskId), env, USER));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "FAILED");
  assert.ok(String(body.error || "").includes("failed: stale"));
});

test("fresh running task is not reconciled", async () => {
  const env = makeEnv();
  const task = seedTask({ taskId: "lc-fresh-1", status: "EXECUTING" });
  await createTaskRecord(env, task);
  const { recovered } = await reconcileStaleTask(env, task);
  assert.equal(recovered, false);
  assert.equal(classifyStaleTask(task), null);
});

test("resolveLiveBoundBranch falls back to main when branch is gone or PR merged", async () => {
  const gone = await resolveLiveBoundBranch({
    env: {}, repo: REPO, boundBranch: "feat/deleted-branch",
    getBranchImpl: async () => { throw new Error("github_branch_http_404"); },
  });
  assert.equal(gone.branch, "main");
  assert.equal(gone.fellBack, true);
  assert.match(gone.notice, /已不存在/);

  const merged = await resolveLiveBoundBranch({
    env: {}, repo: REPO, boundBranch: "feat/merged-branch", prMerged: true,
    getBranchImpl: async () => { throw new Error("must not be called"); },
  });
  assert.equal(merged.branch, "main");
  assert.equal(merged.reason, "pr_merged");
  assert.match(merged.notice, /已合并/);

  const alive = await resolveLiveBoundBranch({
    env: {}, repo: REPO, boundBranch: "feat/alive",
    getBranchImpl: async () => ({ commit: { sha: "a".repeat(40) } }),
  });
  assert.equal(alive.branch, "feat/alive");
  assert.equal(alive.fellBack, false);

  assert.equal(isBranchNotFoundError(new Error("branch_not_found:feat/x")), true);
  assert.equal(isBranchNotFoundError(new Error("http_500 boom")), false);
});

test("raceWithCancel rejects in-flight work once cancellation flips", async () => {
  let cancelled = false;
  const slow = new Promise((resolve) => setTimeout(() => resolve("done"), 5000));
  const racing = raceWithCancel(slow, async () => cancelled, 10);
  setTimeout(() => { cancelled = true; }, 30);
  await assert.rejects(racing, /task_cancelled/);
});

test("chat tool loop stops dispatching tools after the task is cancelled mid-flight", async () => {
  const env = makeEnv();
  const thread = seedTask({ taskId: "lc-loop-1", status: "CHAT", threadType: "chat" });
  await createTaskRecord(env, thread);
  const toolCalls = [];
  let round = 0;
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() {
      round += 1;
      if (round === 1) {
        return { text: "", tool_calls: [{ id: "tc-1", name: "get_pr", arguments: { repo: REPO, pr_number: 7 } }] };
      }
      return { text: "should not happen after cancel", tool_calls: [] };
    },
  };
  const res = await withMockFetch(env, () => handleChat(new Request("https://v2.example.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "查一下 PR #7", repo: REPO, threadId: thread.taskId }),
  }), env, USER, {
    listSpecs: async () => [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } }],
    provider,
    callTool: async (_e, name, args) => {
      toolCalls.push({ name, args });
      // Simulate the user pressing Stop while the tool call is in flight.
      const current = await getTaskRecord(env, USER.userId, REPO, thread.taskId);
      await cancelTask(thread.taskId, urlFor(thread.taskId), env, USER).catch(() => {});
      void current;
      return { content: [{ type: "text", text: JSON.stringify({ number: 7, state: "open", title: "probe" }) }] };
    },
  }));
  const body = await res.json();
  assert.equal(body.cancelled, true);
  assert.match(String(body.reply || ""), /已停止/);
  assert.equal(round, 1, "loop must not start another model round after cancel");
  const saved = await getTaskRecord(env, USER.userId, REPO, thread.taskId);
  assert.equal(saved.status, "CANCELLED");
});

test("frontend wiring exposes stop button, clear-finished and stop-first delete", async () => {
  const panel = await readFile(new URL("../../frontend/js/task-panel.mjs", import.meta.url), "utf8");
  // The stop button's DOM construction lives in summary-format.mjs (split
  // out of task-panel.mjs); task-panel owns the onStop -> api.cancel wiring.
  const summaryFormat = await readFile(new URL("../../frontend/js/summary-format.mjs", import.meta.url), "utf8");
  assert.ok(summaryFormat.includes("bgStopBtn"), "summary line must render a stop button");
  assert.ok(summaryFormat.includes("work-summary-stop"), "stop button must carry its styling hook");
  assert.ok(panel.includes("api.cancel("), "stop button must call the real cancel API");
  // Behavioural proof, not just string scan: a running turn's summary host
  // really contains a stop button and clicking it calls api.cancel.
  const prevDoc = globalThis.document;
  const makeEl = (tag) => ({
    tag, className: "", dataset: {}, children: [], listeners: {}, hidden: false, open: false, textContent: "", disabled: false,
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = [...nodes]; },
    addEventListener(kind, fn) { this.listeners[kind] = fn; },
    querySelector(sel) {
      const cls = sel.replace(/^\./, "");
      const walk = (nodes) => {
        for (const node of nodes) {
          if ((node.className || "").split(" ").includes(cls)) return node;
          const found = walk(node.children || []);
          if (found) return found;
        }
        return null;
      };
      return walk(this.children);
    },
    remove() { this.removed = true; },
  });
  globalThis.document = { createElement: makeEl };
  try {
    const cancelled = [];
    const ws = createWorkSummary({
      api: { taskEventsUrl: () => "/e", cancel: async (id, repo) => { cancelled.push([id, repo]); } },
      EventSourceImpl: class { addEventListener() {} close() {} },
    });
    ws.track({ taskId: "lc-stop-ui", repo: REPO, status: "RUNNING", turnId: "turn-stop", chatTurnState: "executing" }, { subscribe: false });
    ws.event("lc-stop-ui", { seq: 1, type: "tool.call.started", data: { toolCallId: "tc-stop", tool: "workspace_exec", commands: ["git branch"], turnId: "turn-stop" } });
    const host = ws.createHost("lc-stop-ui", "turn-stop");
    assert.equal(host.hidden, false, "running summary row is visible");
    const stopBtn = host.querySelector(".work-summary-stop");
    assert.ok(stopBtn, "panel must render a stop button while running");
    assert.match(stopBtn.textContent, /^(?:停止|Stop)$/);
    stopBtn.listeners.click({ preventDefault() {}, stopPropagation() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(cancelled, [["lc-stop-ui", REPO]], "clicking stop calls the real cancel API");
    ws.closeAll();
  } finally { globalThis.document = prevDoc; }
  assert.ok(panel.includes("bgClearFinishedBtn"), "panel must expose clear-finished");
  assert.ok(panel.includes("api.clearFinishedTasks("), "clear button must call the clear API");
  const apiJs = await readFile(new URL("../../frontend/js/api.mjs", import.meta.url), "utf8");
  assert.ok(apiJs.includes("/api/tasks/clear-finished"), "api client must expose clear-finished endpoint");
  assert.ok(apiJs.includes("stopFirst"), "api client must support stop-first delete");
  const sheet = await readFile(new URL("../../frontend/js/item-sheet.mjs", import.meta.url), "utf8");
  assert.ok(sheet.includes("stopFirst: true"), "home delete must stop running tasks first");
  const i18n = await readFile(new URL("../../frontend/js/i18n.mjs", import.meta.url), "utf8");
  assert.ok(i18n.includes('bgStopBtn: "停止"'), "zh stop label must be present");
  assert.ok(i18n.includes('bgClearFinishedBtn: "清空已结束"'), "zh clear label must be present");
});

test("clearFinishedTasks keeps AWAITING_APPROVAL tasks (not terminal)", async () => {
  const env = makeEnv();
  await createTaskRecord(env, seedTask({ taskId: "lc-clear-await", status: "AWAITING_APPROVAL" }));
  await createTaskRecord(env, seedTask({ taskId: "lc-clear-cancelled", status: "CANCELLED" }));
  const res = await withMockFetch(env, () => clearFinishedTasks(new URL(`https://app.test/api/tasks/clear-finished?repo=${encodeURIComponent(REPO)}`), env, USER));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.deleted, 1);
  assert.ok(await getTaskRecord(env, USER.userId, REPO, "lc-clear-await"), "awaiting-approval must survive clear-finished");
  assert.equal(await getTaskRecord(env, USER.userId, REPO, "lc-clear-cancelled"), null);
});

test("workspace executor forwards AbortSignal to runner dispatch and marks cancelled run", async () => {
  const { executeWorkspaceTool } = await import("../../src/workspace/executor.mjs");
  const env = makeEnv();
  env.MY_GITHUB_MCP = { async fetch(req) { const rpc = await req.json(); const data = rpc.params?.name === "get_branch" ? { name: "main", commit: { sha: "a".repeat(40) } } : {}; return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(data) }] } }); } };
  const task = seedTask({ taskId: "lc-exec-cancel", status: "EXECUTING", branch: "main" });
  await createTaskRecord(env, task);
  const controller = new AbortController();
  let seenSignal = null;
  const res = await executeWorkspaceTool({
    env, principal: USER, task, toolName: "workspace_exec", agentProvider: "stub", toolCallId: "tc-lc-cancel",
    args: { commands: ["echo ok"] },
    signal: controller.signal,
    runnerDispatch: async (payload) => {
      seenSignal = payload.signal;
      controller.abort();
      return { status: payload.signal?.aborted ? "cancelled" : "completed", afterSha: "a".repeat(40), changedPaths: [], logs: ["probe"], runId: 99, runnerCancelled: true };
    },
  });
  assert.equal(seenSignal, controller.signal, "dispatch payload must carry the abort signal");
  assert.equal(res.cancelled, true);
  assert.equal(res.status, "cancelled");
});

test("long task with fresh heartbeat inside runtime ceiling is not killed", async () => {
  const now = Date.now();
  const task = seedTask({
    taskId: "lc-live-long", status: "EXECUTING",
    createdAt: new Date(now - 55 * 60 * 1000).toISOString(),
    updatedAt: new Date(now - 60 * 1000).toISOString(),
    heartbeatAt: new Date(now - 60 * 1000).toISOString(),
  });
  assert.equal(classifyStaleTask(task, now), null);
});
