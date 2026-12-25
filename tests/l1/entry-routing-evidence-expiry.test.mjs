import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { createTaskRecord, getTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { handleChat } from "../../src/orchestrator/entry.mjs";
import { executeApprovedMcpWrite } from "../../src/orchestrator/tool-loop.mjs";
import { APPROVAL_TTL_MS, expireTaskIfNeeded, expireTaskManually, isApprovalExpired } from "../../src/orchestrator/approval-expiry.mjs";
import { enforceExecutionEvidence, summarizeExecutionEvidence } from "../../src/orchestrator/evidence-gate.mjs";
import { createTaskPanel } from "../../frontend/js/task-panel.mjs";

const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };
const SPECS = [
  { name: "get_pr", description: "Get PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "close_pr", description: "Close PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "delete_branch", description: "Delete branch", inputSchema: { type: "object", properties: { repo: { type: "string" }, branch: { type: "string" } } } },
];

function makeEnv() {
  const envRef = { env: null };
  const objects = new Map();
  const auditEvents = [];
  const removedIndex = [];
  const TASKS = {
    idFromName: (key) => key,
    get(key) {
      if (!objects.has(key)) {
        const values = new Map();
        const state = {
          storage: {
            async get(name) { return values.has(name) ? structuredClone(values.get(name)) : undefined; },
            async put(name, value) { values.set(name, structuredClone(value)); },
            async delete(name) { values.delete(name); },
            async list(opts = {}) {
              const prefix = opts.prefix || "";
              const entries = [...values.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b));
              return new Map(entries.map(([k, v]) => [k, structuredClone(v)]));
            },
            async setAlarm() {},
            async deleteAlarm() {},
          },
        };
        objects.set(key, { state, instance: null });
      }
      const entry = objects.get(key);
      return {
        fetch(input, init) {
          const req = input instanceof Request ? input : new Request(input, init);
          if (req.url.endsWith("/index/remove")) {
            return req.clone().json().then((body) => {
              removedIndex.push(body.taskId);
              if (!entry.instance) entry.instance = new TaskRecord(entry.state, envRef.env);
              return entry.instance.fetch(req);
            });
          }
          if (!entry.instance) entry.instance = new TaskRecord(entry.state, envRef.env);
          return entry.instance.fetch(req);
        },
      };
    },
  };
  envRef.env = {
    ...githubAppTestBindings([REPO]),
    TASKS,
    AUDIT: {
      idFromName: (k) => k,
      get: () => ({
        fetch: async (_u, init) => {
          auditEvents.push(JSON.parse(init.body));
          return Response.json({ ok: true });
        },
      }),
    },
    PROVIDER: "groq", GROQ_KEYS: "test-key", AI_MODEL: "openai/gpt-oss-120b",
  };
  return { env: envRef.env, auditEvents, removedIndex };
}

async function listEvents(env, task) {
  const res = await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task-record/events?after=0");
  return (await res.json()).events || [];
}

test("PR2-1: AWAITING_APPROVAL task-bound message enters tool loop with all tools mounted", async () => {
  const { env } = makeEnv();
  const task = {
    taskId: "await-approval-1", userId: USER.userId, repo: REPO,
    status: "AWAITING_APPROVAL", version: 1, instruction: "旧审批任务",
    createdAt: new Date(Date.now() - 626 * 60 * 1000).toISOString(),
    updatedAt: new Date(Date.now() - 626 * 60 * 1000).toISOString(),
    branch: "code/old-pr", pr: { number: 95, state: "open", merged: false },
    diff: [{ path: "README.md", status: "modified" }], messages: [], steps: [],
  };
  await createTaskRecord(env, task);
  let mountedTools = [];
  const provider = {
    provider: "stub", model: "s",
    async completeDetailed(_msgs, opts) {
      mountedTools = opts?.tools || [];
      return { text: "PR #95 现已处理为关闭态，分支那边我处理掉啦。", tool_calls: [] };
    },
  };
  const req = new Request("https://v2.example/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: REPO, taskId: task.taskId, message: "帮我关掉 PR #95 并删分支" }),
  });
  const res = await handleChat(req, env, USER, { provider, listSpecs: async () => SPECS });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.toolsMounted, true);
  assert.ok(mountedTools.some((t) => t.name === "workspace_exec"));
  assert.ok(mountedTools.some((t) => t.name === "close_pr"));
  assert.ok(mountedTools.some((t) => t.name === "delete_branch"));
  assert.equal(body.evidenceBlocked, true);
  assert.match(body.reply, /服务端拦截（无执行证据）/);
  const ev = await listEvents(env, task);
  assert.ok(ev.some((e) => e.type === "stream.warning" && e.data?.code === "unverified_action_claim_blocked"));
});

test("PR2-2: command intent triggers workspace_exec directly (read-only no branch, write pops card)", async () => {
  const { env } = makeEnv();
  const task = {
    taskId: "cmd-task-1", userId: USER.userId, repo: REPO,
    status: "EXECUTING", version: 1, instruction: "执行命令测试",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    messages: [], steps: [], diff: [],
  };
  await createTaskRecord(env, task);
  let execBranch = null;
  let round = 0;
  const roProvider = {
    provider: "stub", model: "s",
    async completeDetailed() {
      round += 1;
      if (round === 1) return { text: "", tool_calls: [{ id: "ro-1", name: "workspace_exec", arguments: { commands: ["git branch --show-current"] } }] };
      return { text: "当前分支为 main。", tool_calls: [] };
    },
  };
  const roRes = await handleChat(new Request("https://v2.example/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: REPO, taskId: task.taskId, message: "跑一下 git branch --show-current" }),
  }), env, USER, {
    provider: roProvider,
    listSpecs: async () => SPECS,
    executeWorkspace: async ({ task: execTask }) => {
      execBranch = execTask.branch;
      return { ok: true, status: "completed", logs: ["main"] };
    },
  });
  const roBody = await roRes.json();
  assert.equal(roRes.status, 200);
  assert.equal(execBranch, "main");
  assert.equal(roBody.awaitingToolApproval, undefined);
  assert.match(roBody.reply, /main/);

  const wrProvider = {
    provider: "stub", model: "s",
    async completeDetailed() {
      return { text: "", tool_calls: [{ id: "wr-1", name: "workspace_exec", arguments: { commands: ["wrangler deploy"] } }] };
    },
  };
  const wrRes = await handleChat(new Request("https://v2.example/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo: REPO, taskId: task.taskId, message: "wrangler deploy" }),
  }), env, USER, { provider: wrProvider, listSpecs: async () => SPECS });
  const wrBody = await wrRes.json();
  assert.equal(wrRes.status, 200);
  assert.equal(wrBody.awaitingToolApproval, true);
  assert.equal(wrBody.approvalCard?.toolName, "workspace_exec");
  assert.equal(wrBody.approvalCard?.highImpact, true);
});

test("PR2-3: evidence gate enforces target + toolCallId correlation and per-claim checks", async () => {
  const noEvents = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "搞定了，分支那边我处理掉啦。", events: [],
  });
  assert.equal(noEvents.blocked, true);
  assert.equal(noEvents.reason, "no_tool_execution_event");

  // Missing readback event for close_pr #95
  const unverifiedWrite = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "我已经关闭 PR #95 了。",
    events: [{ seq: 1, type: "tool.call.finished", data: { toolCallId: "w-95", tool: "close_pr", ok: true, target: { repo: REPO, pr_number: 95 } } }],
  });
  assert.equal(unverifiedWrite.blocked, true);
  assert.equal(unverifiedWrite.reason, "missing_write_readback_event");

  // Closing #95 then reading back #94 (target mismatch) MUST be blocked!
  const wrongTargetReadback = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "我已经关闭 PR #95 并回读确认 state=closed。",
    events: [
      { seq: 1, type: "tool.call.finished", data: { toolCallId: "w-95", tool: "close_pr", ok: true, target: { repo: REPO, pr_number: 95 } } },
      { seq: 2, type: "tool.call.finished", data: { toolCallId: "v-94", parentToolCallId: "w-95", tool: "get_pr", ok: true, target: { repo: REPO, pr_number: 94 } } },
    ],
  });
  assert.equal(wrongTargetReadback.blocked, true);
  assert.equal(wrongTargetReadback.reason, "readback_target_mismatch");

  // Closing #95 then reading back #95 with wrong/missing parentToolCallId MUST be blocked!
  const wrongCallIdReadback = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "我已经关闭 PR #95 并回读确认 state=closed。",
    events: [
      { seq: 1, type: "tool.call.finished", data: { toolCallId: "w-95", tool: "close_pr", ok: true, target: { repo: REPO, pr_number: 95 } } },
      { seq: 2, type: "tool.call.finished", data: { toolCallId: "v-95", parentToolCallId: "other-call", tool: "get_pr", ok: true, target: { repo: REPO, pr_number: 95 } } },
    ],
  });
  assert.equal(wrongCallIdReadback.blocked, true);
  assert.equal(wrongCallIdReadback.reason, "readback_tool_call_id_mismatch");

  const missingCallIdReadback = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "我已经关闭 PR #95。",
    events: [
      { seq: 1, type: "tool.call.finished", data: { toolCallId: "w-95", tool: "close_pr", ok: true, target: { repo: REPO, pr_number: 95 } } },
      { seq: 2, type: "tool.call.finished", data: { toolCallId: "v-95", tool: "get_pr", ok: true, target: { repo: REPO, pr_number: 95 } } },
    ],
  });
  assert.equal(missingCallIdReadback.blocked, true);
  assert.equal(missingCallIdReadback.reason, "readback_tool_call_id_mismatch");

  // Properly correlated write + readback for #95 passes ONLY for #95!
  const verified95Events = [
    { seq: 1, type: "tool.call.finished", data: { toolCallId: "w-95", tool: "close_pr", ok: true, target: { repo: REPO, pr_number: 95 } } },
    { seq: 2, type: "tool.call.finished", data: { toolCallId: "v-95", parentToolCallId: "w-95", tool: "get_pr", ok: true, target: { repo: REPO, pr_number: 95 } } },
  ];
  const verifiedWrite = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "我已经关闭 PR #95 并回读确认 state=closed。",
    events: verified95Events,
  });
  assert.equal(verifiedWrite.blocked, false);

  // One verified write MUST NOT greenlight an unverified branch deletion in the same reply!
  const mixedBranchClaim = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "已关闭 PR #95，同时删掉了分支 feat/old。",
    events: verified95Events,
  });
  assert.equal(mixedBranchClaim.blocked, true);
  assert.equal(mixedBranchClaim.reason, "unverified_additional_claim");
  assert.match(mixedBranchClaim.reply, /delete_branch feat\/old/);

  // One verified close_pr #95 MUST NOT greenlight close_pr #96 in the same reply!
  const mixedPrClaim = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "已关闭 PR #95并关闭 PR #96。",
    events: verified95Events,
  });
  assert.equal(mixedPrClaim.blocked, true);
  assert.equal(mixedPrClaim.reason, "unverified_additional_claim");
  assert.match(mixedPrClaim.reply, /close_pr #96/);

  // Both claims verified with matching parentToolCallId + target -> PASS!
  const bothVerified = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "已关闭 PR #95，同时删掉了分支 feat/old。",
    events: [
      ...verified95Events,
      { seq: 3, type: "tool.call.finished", data: { toolCallId: "w-br", tool: "delete_branch", ok: true, target: { repo: REPO, branch: "feat/old" } } },
      { seq: 4, type: "tool.call.finished", data: { toolCallId: "v-br", parentToolCallId: "w-br", tool: "get_branch", ok: true, target: { repo: REPO, branch: "feat/old" } } },
    ],
  });
  assert.equal(bothVerified.blocked, false);

  const readOnlySummary = await enforceExecutionEvidence({
    env: {}, task: { taskId: "x" }, reply: "PR #94 状态：已合并关闭。",
    events: [{ seq: 1, type: "tool.call.finished", data: { toolCallId: "r-94", tool: "get_pr", ok: true, target: { repo: REPO, pr_number: 94 } } }],
  });
  assert.equal(readOnlySummary.blocked, false);

  const evSummary = summarizeExecutionEvidence([
    { seq: 1, type: "command.finished", data: { command: "git branch --show-current", exitCode: 0 } },
    { seq: 2, type: "tool.call.finished", data: { tool: "workspace_exec", ok: true, readOnly: true } },
  ]);
  assert.equal(evSummary.hasSuccessfulCommand, true);
  assert.equal(evSummary.hasSuccessfulRead, true);
  assert.equal(evSummary.hasSuccessfulWrite, false);
});

test("PR2-3b: executeApprovedMcpWrite persists parentToolCallId and target on write and readback events", async () => {
  const { env } = makeEnv();
  const task = {
    taskId: "exec-link-1", userId: USER.userId, repo: REPO,
    status: "CHAT", version: 1, instruction: "关闭 PR #95",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    messages: [], steps: [], diff: [],
  };
  await createTaskRecord(env, task);
  const pendingAction = {
    actionType: "mcp_write_approval", status: "pending",
    knownParams: { toolName: "close_pr", args: { repo: REPO, pr_number: 95 } },
  };
  const res = await executeApprovedMcpWrite({
    env, user: USER, repo: REPO, task, conversationThread: task, pendingAction,
    provider: { async complete() { return "已关闭 PR #95 并回读确认 closed。"; } },
    persist: async ({ reply }) => ({ ...task, reply }),
    callTool: async (_env, name, args) => {
      if (name === "close_pr") return { number: args.pr_number, state: "closed" };
      if (name === "get_pr") return { number: args.pr_number, state: "closed", merged: false };
      throw new Error("unexpected tool " + name);
    },
  });
  assert.equal(res.status, 200);
  const events = await listEvents(env, task);
  const writeEv = events.find((e) => e.type === "tool.call.finished" && e.data?.tool === "close_pr");
  const readEv = events.find((e) => e.type === "tool.call.finished" && e.data?.tool === "get_pr");
  assert.ok(writeEv && readEv);
  assert.equal(writeEv.data.target?.pr_number, 95);
  assert.equal(writeEv.data.target?.repo, REPO.toLowerCase());
  assert.equal(readEv.data.parentToolCallId, writeEv.data.toolCallId);
  assert.equal(readEv.data.target?.pr_number, 95);
  assert.equal(readEv.data.target?.repo, REPO.toLowerCase());
  const check = await enforceExecutionEvidence({
    env: {}, task, reply: "已关闭 PR #95。", events,
  });
  assert.equal(check.blocked, false);
});

test("PR2-4: 626-minute AWAITING_APPROVAL task auto-expires and manual expire preserves evidence", async () => {
  assert.equal(APPROVAL_TTL_MS, 6 * 60 * 60 * 1000);
  const { env, auditEvents, removedIndex } = makeEnv();
  const staleAt = new Date(Date.now() - 626 * 60 * 1000).toISOString();
  const staleTask = {
    taskId: "stale-626", userId: USER.userId, repo: REPO,
    status: "AWAITING_APPROVAL", version: 1, instruction: "挂了626分钟的审批任务",
    createdAt: staleAt, statusChangedAt: staleAt, updatedAt: staleAt,
    branch: "code/stale-626", pr: { number: 88, state: "open", merged: false },
    diff: [{ path: "docs/note.md", status: "modified" }],
    steps: [{ id: "server-approval", title: "等待审批", status: "in_progress", source: "server" }],
  };
  await createTaskRecord(env, staleTask);
  assert.equal(isApprovalExpired(staleTask, Date.now()), true);
  const auto = await expireTaskIfNeeded(env, staleTask, { nowMs: Date.now() });
  assert.equal(auto.expired, true);
  assert.equal(auto.task.status, "EXPIRED");
  assert.deepEqual(auto.task.diff, staleTask.diff);
  assert.deepEqual(auto.task.pr, staleTask.pr);
  assert.ok(removedIndex.includes("stale-626"));
  assert.ok(auditEvents.some((e) => e.type === "task.approval.expired" && e.payload?.reason === "ttl_expired"));

  const freshTask = {
    ...staleTask, taskId: "manual-exp-1", status: "AWAITING_APPROVAL", version: 1,
    expiredAt: undefined, approvalExpiresAt: undefined, error: null,
    createdAt: new Date().toISOString(), statusChangedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  await createTaskRecord(env, freshTask);
  const manualRes = await expireTaskManually("manual-exp-1", new URL("https://v2.example/api/tasks/manual-exp-1/expire?repo=" + encodeURIComponent(REPO)), env, USER);
  assert.equal(manualRes.status, 200);
  const manualBody = await manualRes.json();
  assert.equal(manualBody.status, "EXPIRED");
  assert.equal(manualBody.reason, "manual_expiry");
  assert.deepEqual(manualBody.task.diff, freshTask.diff);
  assert.ok(removedIndex.includes("manual-exp-1"));
  const saved = await getTaskRecord(env, USER.userId, REPO, "manual-exp-1");
  assert.equal(saved.status, "EXPIRED");

  const runningTask = { ...freshTask, taskId: "run-no-exp", status: "EXECUTING" };
  await createTaskRecord(env, runningTask);
  const blockRes = await expireTaskManually("run-no-exp", new URL("https://v2.example/api/tasks/run-no-exp/expire?repo=" + encodeURIComponent(REPO)), env, USER);
  assert.equal(blockRes.status, 409);
});

test("PR2-5: task panel renders expire and delete buttons safely for AWAITING_APPROVAL tasks", async () => {
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevSetInterval = globalThis.setInterval;
  const nodes = [];
  function makeEl(tag) {
    const node = {
      tagName: tag.toUpperCase(), className: "", textContent: "", hidden: false, disabled: false,
      dataset: {}, children: [], attrs: {}, listeners: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      querySelector() { return null; },
    };
    nodes.push(node);
    return node;
  }
  globalThis.document = {
    createElement: makeEl,
    body: { append() {} },
    addEventListener() {},
    visibilityState: "visible",
  };
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  globalThis.setInterval = () => 1;
  const calls = [];
  try {
    const panel = createTaskPanel({
      api: {
        taskEventsUrl: () => "/events",
        expireTask: async (id, repo) => { calls.push(["expire", id, repo]); },
        deleteTask: async (id, repo) => { calls.push(["delete", id, repo]); },
      },
      getRepo: () => REPO,
      EventSourceImpl: null,
    });
    panel.track({ taskId: "t-await", repo: REPO, status: "AWAITING_APPROVAL", instruction: "626m old", createdAt: new Date(Date.now() - 626 * 60000).toISOString() }, { focus: true });
    const toggle = nodes.find((n) => n.className === "bg-task-toggle");
    toggle.listeners.click[0]();
    const expireBtn = nodes.find((n) => n.className.includes("bg-task-action-btn expire"));
    const deleteBtn = nodes.find((n) => n.className.includes("bg-task-action-btn delete"));
    assert.ok(expireBtn, "expire button should render for AWAITING_APPROVAL");
    assert.ok(deleteBtn, "delete button should render for AWAITING_APPROVAL");
    await expireBtn.listeners.click[0]();
    assert.deepEqual(calls, [["expire", "t-await", REPO]]);
    assert.equal(panel.has("t-await"), false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.setInterval = prevSetInterval;
  }
});
