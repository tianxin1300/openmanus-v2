import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { mountMcpTools, classifyMcpTool, verifyMcpWriteReadback, assertWriteCompletionEvidence, looksLikeWriteClaim } from "../../src/tools/mcp-catalog.mjs";
import { shouldMountChatTools, runChatToolLoop, executeApprovedMcpWrite } from "../../src/orchestrator/tool-loop.mjs";
import { handleConfirmedChatCommand } from "../../src/orchestrator/command-execution.mjs";
import { createTaskState, reduceTaskEvent } from "../../frontend/js/task-panel.mjs";

async function listTaskEvents(env, task, after = 0) { const r = await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task-record/events?after=" + after); return r.json(); }
const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };

function makeEnv() {
  const envRef = { env: null };
  const objects = new Map();
  const TASKS = {
    idFromName: (key) => key,
    get(key) {
      if (!objects.has(key)) {
        const values = new Map();
        const state = { storage: {
          async get(name) { return values.has(name) ? structuredClone(values.get(name)) : undefined; },
          async put(name, value) { values.set(name, structuredClone(value)); },
          async list(opts = {}) {
            const prefix = opts.prefix || "";
            const entries = [...values.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
            return new Map(entries.map(([k, v]) => [k, structuredClone(v)]));
          },
          async setAlarm() {},
          async deleteAlarm() {},
        } };
        objects.set(key, { state, instance: null });
      }
      const entry = objects.get(key);
      return { fetch(input, init) {
        if (!entry.instance) entry.instance = new TaskRecord(entry.state, envRef.env);
        return entry.instance.fetch(input instanceof Request ? input : new Request(input, init));
      } };
    },
  };
  envRef.env = {
    ...githubAppTestBindings([REPO]),
    TASKS,
    AUDIT: { idFromName: (k) => k, get: () => ({ fetch: async () => Response.json({ ok: true }) }) },
  };
  return envRef.env;
}

const SAMPLE_SPECS = [
  { name: "get_pr", description: "Read PR status", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "close_pr", description: "Close PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "set_secret", description: "Forbidden secret tool", inputSchema: { type: "object", properties: {} } },
];

test("mountMcpTools filters forbidden secret tools and classifies read/write_gated accurately", async () => {
  const mounted = await mountMcpTools({}, { listSpecs: async () => SAMPLE_SPECS });
  assert.equal(mounted.ok, true);
  assert.deepEqual(mounted.tools.map((t) => t.name), ["get_pr", "close_pr"]);
  assert.equal(classifyMcpTool("get_pr"), "read");
  assert.equal(classifyMcpTool("close_pr"), "write_gated");
  assert.equal(classifyMcpTool("set_secret"), "forbidden");
});

test("runChatToolLoop surfaces honest failure when tools/list fails and logs tool.mount.failed", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-mount-fail", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread,
    provider: { completeDetailed: async () => { throw new Error("must_not_call_model"); } },
    message: "查 PR #90 状态",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => { throw new Error("mcp_unreachable"); },
  });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.toolsMounted, false);
  assert.equal(body.toolMountFailed, true);
  assert.match(body.reply, /未挂载|无法拉取/);
  const ev = await listTaskEvents(env, thread, 0);
  assert.ok(ev.events.some((e) => e.type === "tool.mount.failed"));
});

test("runChatToolLoop executes read tool closed loop and records events", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-pr-read", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  assert.equal(shouldMountChatTools({ message: "查 PR #90 状态" }), true);
  let round = 0;
  const provider = {
    provider: "stub", model: "stub-1", lastUsed: { provider: "stub", model: "stub-1" },
    async completeDetailed(messages, opts) {
      round++;
      assert.ok(opts.tools.some((t) => t.name === "get_pr"));
      if (round === 1) {
        return { text: "", tool_calls: [{ id: "tc-1", name: "get_pr", arguments: { repo: REPO, pr_number: 90 } }] };
      }
      const toolMsg = messages.find((m) => m.role === "tool");
      assert.ok(toolMsg && toolMsg.content.includes("open"));
      return { text: "PR #90 当前状态为开启中。", tool_calls: [] };
    },
  };
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread, provider,
    message: "查 PR #90 状态",
    persist: async ({ reply, boundPr }) => ({ ...thread, reply, boundPr }),
    listSpecs: async () => SAMPLE_SPECS,
    callTool: async (_env, name, args) => {
      assert.equal(name, "get_pr");
      assert.equal(args.pr_number, 90);
      return { content: [{ type: "text", text: JSON.stringify({ number: 90, state: "open", merged: false, title: "Test PR 90" }) }] };
    },
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.toolsMounted, true);
  assert.match(body.reply, /PR #90/);
  assert.equal(body.toolCalls.length, 1);
  const ev = await listTaskEvents(env, thread, 0);
  const types = ev.events.map((e) => e.type);
  assert.ok(types.includes("tool.mounted"));
  assert.ok(types.includes("tool.call.started"));
  assert.ok(types.includes("tool.call.finished"));
  const panelState = createTaskState(thread);
  for (const e of ev.events) reduceTaskEvent(panelState, e);
  assert.ok(panelState.lines.some((l) => l.includes("get_pr")));
});

test("runChatToolLoop blocks fake write claim without execution evidence", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-fake-claim", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  assert.equal(looksLikeWriteClaim("我已经关闭 PR #90 了。"), true);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread,
    provider: { provider: "stub", model: "s", async completeDetailed() { return { text: "我已经关闭 PR #90 了。", tool_calls: [] }; } },
    message: "查 PR #90",
    persist: async ({ reply }) => ({ ...thread, reply }),
    listSpecs: async () => SAMPLE_SPECS,
  });
  const body = await res.json();
  assert.match(body.reply, /服务端拦截/);
});

test("write gate intercepts close_pr, then approved write runs readback verification and clears boundPr", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-close-pr", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", boundPr: { number: 90, state: "open", merged: false }, messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  const first = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: thread, canonicalThread: thread,
    provider: { provider: "stub", model: "s", async completeDetailed() { return { text: "", tool_calls: [{ id: "w-1", name: "close_pr", arguments: { repo: REPO, pr_number: 90 } }] }; } },
    message: "关掉 PR #90",
    persist: async ({ reply, pendingAction }) => ({ ...thread, reply, pendingAction }),
    listSpecs: async () => SAMPLE_SPECS,
    callTool: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const firstBody = await first.json();
  assert.equal(firstBody.pendingAction.actionType, "mcp_write_approval");
  assert.equal(firstBody.awaitingToolApproval, true);

  let prState = "open";
  const calls = [];
  const callTool = async (_env, name, args) => {
    calls.push(name);
    if (name === "close_pr") { prState = "closed"; return { content: [{ type: "text", text: JSON.stringify({ number: args.pr_number, state: "closed", merged: false }) }] }; }
    if (name === "get_pr") return { content: [{ type: "text", text: JSON.stringify({ number: args.pr_number, state: prState, merged: false }) }] };
    throw new Error("unexpected:" + name);
  };
  const approved = await executeApprovedMcpWrite({
    env, user: USER, repo: REPO, task: thread, conversationThread: thread,
    pendingAction: firstBody.pendingAction,
    provider: { async complete() { return "PR #90 已关闭并通过回读确认 state=closed。"; } },
    persist: async ({ reply, pendingAction, boundPr }) => ({ ...thread, reply, pendingAction, boundPr }),
    callTool,
  });
  const body = await approved.json();
  assert.equal(approved.status, 200);
  assert.deepEqual(calls, ["close_pr", "get_pr"]);
  assert.equal(body.verified, true);
  assert.equal(body.boundPrCleared, true);
  assert.equal(body.boundPr, null);
  const ev = await listTaskEvents(env, thread, 0);
  const types = ev.events.map((e) => e.type);
  assert.ok(types.includes("tool.approval.requested"));
  assert.ok(types.includes("tool.approval.approved"));
  assert.ok(types.includes("tool.call.finished"));

  // Readback mismatch fails closed
  const badVerify = await verifyMcpWriteReadback({
    env, toolName: "close_pr", args: { repo: REPO, pr_number: 90 }, scope: { user: USER },
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ number: 90, state: "open" }) }] }),
  });
  assert.equal(badVerify.verified, false);
  assert.equal(assertWriteCompletionEvidence({ toolName: "close_pr", execResult: { ok: true }, verification: badVerify }).ok, false);
});

test("handleConfirmedChatCommand mirrors runner output events onto chat thread", async () => {
  const env = makeEnv();
  const thread = { taskId: "chat-term-1", userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const workTask = { taskId: "work-term-1", userId: USER.userId, repo: REPO, status: "EXECUTING", branch: "code/term-1", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await createTaskRecord(env, thread);
  await createTaskRecord(env, workTask);
  const res = await handleConfirmedChatCommand({
    env, user: USER, repo: REPO, task: workTask, conversationThread: thread,
    command: "git branch --show-current", branch: "code/term-1",
    provider: { async complete() { return "ok"; } },
    principal: { ...USER, tenantId: USER.userId, capabilitySet: [] },
    boundPayload: {},
    persist: async () => thread,
  });
  const body = await res.json();
  assert.equal(body.hasEvents, true);
  assert.ok(body.commandExecution);
  const ev = await listTaskEvents(env, thread, 0);
  assert.ok(ev.events.some((e) => e.type === "command.started"));
  assert.ok(ev.events.some((e) => e.type === "exec.finished"));
});
