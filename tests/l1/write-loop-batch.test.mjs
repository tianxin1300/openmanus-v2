import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { handleChat as handleChatEntry } from "../../src/orchestrator/entry.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
// Task turns enqueue (202 queued_task); settle drives the alarm step
// to the terminal/awaiting result these assertions were written for.
const handleChat = async (req, env, ...rest) => settleQueuedChat(env, await handleChatEntry(req, env, ...rest));
import { decideTaskApproval as decideTaskApprovalRaw } from "../../src/orchestrator/approval-decision.mjs";
// Decision acks immediately; execution runs on the chat alarm lane.
const decideTaskApproval = async (...args) => settleQueuedChat(args[3], await decideTaskApprovalRaw(...args));
import { expandCompoundCommand, validateCommandBatch } from "../../src/workspace/command-policy.mjs";
import { ensureWriteBranch, resolveWriteBranch } from "../../src/orchestrator/branch-fallback.mjs";
import { createWorkSummary, formatTaskStepMeta, formatWorkSummaryText, groupEventsByTurn } from "../../frontend/js/task-panel.mjs";

// Write-loop closure: fragmented write calls merge into ONE full-batch
// approval card on an auto code/task-* branch, one approval executes the
// whole batch there, compound && commands split safely or fail in plain
// language, and the summary line is per turn. All through the real
// handleChat / decideTaskApproval entry points.
const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access",
  capabilitySet: ["chat:send", "task:read", "task:create", "task:approve", "task:advance", "audit:append", "provider:invoke", "workspace:exec"] };
const SHA = "a".repeat(40);
const SPECS = [
  { name: "list_branches", description: "List branches", inputSchema: { type: "object", properties: { repo: { type: "string" } } } },
  { name: "get_branch", description: "Get branch", inputSchema: { type: "object", properties: { repo: { type: "string" }, branch: { type: "string" } } } },
];
function makeStorage() {
  const map = new Map();
  return {
    async get(k) { return map.has(k) ? structuredClone(map.get(k)) : undefined; },
    async put(k, v) { map.set(k, structuredClone(v)); },
    async delete(k) { map.delete(k); },
    async list(opts = {}) {
      const prefix = opts.prefix || "";
      return new Map([...map.entries()].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, structuredClone(v)]));
    },
    async setAlarm() {}, async deleteAlarm() {},
  };
}
function makeEnv() {
  const envRef = { env: null };
  const tasks = new Map(); const audits = new Map();
  envRef.env = {
    ...githubAppTestBindings([REPO]),
    TASKS: {
      idFromName: (k) => k,
      get(k) {
        if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeStorage() }, envRef.env));
        const rec = tasks.get(k);
        return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
      },
    },
    AUDITS: {
      idFromName: (k) => k,
      get(k) {
        if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeStorage() }, envRef.env));
        const rec = audits.get(k);
        return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
      },
    },
  };
  return envRef.env;
}
function thread(id, extra = {}) {
  return {
    taskId: id, userId: USER.userId, repo: REPO, threadType: "chat", status: "CHAT", version: 1,
    ref: "main", parentTaskId: null, correlationId: "corr-" + id, rootThreadId: id, error: null, attachments: [],
    instruction: "chat", messages: [], steps: [], diff: [], branch: null, pr: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra,
  };
}
const mcpResult = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
async function listEvents(env, task) {
  const res = await taskRecordStub(env, task.userId, task.repo, task.taskId)
    .fetch("https://task-record.internal/events?after=0");
  return (await res.json()).events || [];
}
function chatReq(message, extra = {}) {
  return new Request("https://v2.example.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, repo: REPO, ...extra }),
  });
}
function approvalReq(taskId, actionId) {
  return new Request("https://v2.example.test/api/tasks/" + taskId + "/approval-decision?repo=" + encodeURIComponent(REPO), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ actionId, decision: "approve" }),
  });
}
// Round 0 emits the given tool calls; any later round (tool results in
// history) answers with plain text. complete() returns "" so approval
// replies use the deterministic branch+SHA fallback.
const providerFor = (toolCalls) => ({
  async complete() { return ""; },
  async completeDetailed(messages) {
    if (messages.some((m) => m.role === "tool")) return { text: "done", tool_calls: [] };
    return { text: "", tool_calls: toolCalls };
  },
});
const execCall = (id, commands, extra = {}) => ({ id, name: "workspace_exec", arguments: { commands, ...extra } });

test("fragmented write calls merge into one full-batch card on auto code/task-* branch; one approval executes whole batch there", async () => {
  const env = makeEnv();
  const task = thread("chat-11111111-1111-4111-8111-111111111111");
  await createTaskRecord(env, task);
  const turnId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const fragments = [["mkdir -p docs"], ["mkdir -p docs/sub"], ["git add docs"]];
  const res = await handleChat(chatReq("在任务分支建 docs 并 git add", { threadId: task.taskId, turnId }), env, USER, {
    provider: providerFor(fragments.map((commands, i) => execCall("tc-frag-" + i, commands))),
    listSpecs: async () => SPECS,
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  const allCommands = ["mkdir -p docs", "mkdir -p docs/sub"]; // git add is server-owned, stripped cross-fragment
  assert.ok(body.approvalCard, "exactly one approval card for the whole batch");
  assert.deepEqual(body.approvalCard.commands, allCommands, "card carries every non-server-owned fragment command");
  for (const c of allCommands) assert.ok(body.approvalCard.detail.includes(c), "card detail shows: " + c);
  assert.match(body.approvalCard.branch, /^code\/task-/, "unbound write batch auto-resolves a task branch, never main");
  assert.equal(body.task.pendingAction.knownParams.branch, body.approvalCard.branch, "pendingAction branch == card branch");
  assert.deepEqual(body.task.pendingAction.knownParams.commands, allCommands);
  assert.deepEqual(body.task.pendingAction.knownParams.toolCallIds, ["tc-frag-0", "tc-frag-1", "tc-frag-2"]);
  assert.equal(body.toolCalls.filter((c) => c.awaitingApproval).length, 3);

  const ensured = [];
  const executed = [];
  const req = approvalReq(task.taskId, body.approvalCard.actionId);
  const decided = await decideTaskApproval(task.taskId, req, new URL(req.url), env, USER, {
    provider: providerFor([]),
    ensureWriteBranch: async (input) => { ensured.push(input); return { branch: input.branch, headSha: SHA, created: true }; },
    executeWorkspace: async (input) => { executed.push(input); return { ok: true, status: "completed", logs: ["done"], after_sha: SHA, run_url: "https://example.test/run/1" }; },
  });
  const decidedBody = await decided.json();
  assert.equal(decidedBody.decision, "approve");
  assert.equal(ensured.length, 1, "auto branch ensured once before execution");
  assert.equal(ensured[0].branch, body.approvalCard.branch);
  assert.equal(executed.length, 1, "one approval executes the batch once, not per fragment");
  assert.deepEqual(executed[0].args.commands, allCommands, "whole batch reaches the executor");
  assert.equal(executed[0].task.branch, body.approvalCard.branch, "execution branch == card branch");
  assert.notEqual(executed[0].task.branch, "main", "main is never written");
  assert.equal(decidedBody.task.chatTurn.state, "done");
  assert.ok(decidedBody.reply.includes(body.approvalCard.branch), "reply reports the branch");
  assert.ok(decidedBody.reply.includes(SHA.slice(0, 12)), "reply reports the commit SHA");
  assert.equal(decidedBody.task.boundBranch, body.approvalCard.branch, "branch binds to the conversation for later turns");
  assert.equal(decidedBody.task.pendingAction, null);

  const events = await listEvents(env, task);
  const requested = events.filter((e) => e.type === "tool.approval.requested");
  assert.equal(requested.length, 3, "each fragment row gets its approval event");
  for (const e of events.filter((ev) => ev.type.startsWith("tool."))) {
    assert.equal(e.data.turnId, turnId, "every tool event carries its turnId: " + e.type);
  }
  const finished = events.filter((e) => e.type === "tool.call.finished" && e.data.ok);
  assert.deepEqual(finished.map((e) => e.data.toolCallId).sort(), ["tc-frag-0", "tc-frag-1", "tc-frag-2"],
    "all fragment rows finish after the single approval");
});

test("bound branch is reused on the card instead of auto-creating one", async () => {
  const env = makeEnv();
  const task = thread("chat-22222222-2222-4222-8222-222222222222", { branch: "code/task-bound9" });
  await createTaskRecord(env, task);
  const res = await handleChat(chatReq("建目录", { threadId: task.taskId, turnId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1" }), env, USER, {
    provider: providerFor([execCall("tc-bound", ["mkdir -p docs"])]),
    listSpecs: async () => SPECS,
    getBranchImpl: async () => ({ commit: { sha: SHA } }),
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  assert.equal(body.approvalCard.branch, "code/task-bound9");
  assert.equal(body.task.pendingAction.knownParams.branch, "code/task-bound9");
  assert.equal(resolveWriteBranch({ boundBranch: "main", taskId: task.taskId }), "code/task-222222222222");
});

test("conflicting patch_blob_sha fragments are rejected in plain language, no card, nothing executed", async () => {
  const env = makeEnv();
  const task = thread("chat-33333333-3333-4333-8333-333333333333");
  await createTaskRecord(env, task);
  const res = await handleChat(chatReq("应用补丁", { threadId: task.taskId, turnId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1" }), env, USER, {
    provider: providerFor([
      execCall("tc-p1", ["git status"], { patch_blob_sha: "b".repeat(40) }),
      execCall("tc-p2", ["git status"], { patch_blob_sha: "c".repeat(40) }),
    ]),
    listSpecs: async () => SPECS,
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute"); },
  });
  const body = await res.json();
  assert.equal(body.approvalCard, undefined, "no approval card for an unmergeable batch");
  const events = await listEvents(env, task);
  const failed = events.filter((e) => e.type === "tool.call.finished" && !e.data.ok);
  assert.equal(failed.length, 0, "regroup fragments get no failed step rows");
  assert.equal(events.filter((e) => e.type === "stream.warning").length, 2, "system notes instead");
});

test("compound && command splits into validated commands on the card", async () => {
  const env = makeEnv();
  const task = thread("chat-44444444-4444-4444-8444-444444444444");
  await createTaskRecord(env, task);
  const res = await handleChat(chatReq("建目录并 add", { threadId: task.taskId, turnId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd1" }), env, USER, {
    provider: providerFor([execCall("tc-compound", ["mkdir -p docs && git add docs"])]),
    listSpecs: async () => SPECS,
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  assert.deepEqual(body.approvalCard.commands, ["mkdir -p docs", "git add docs"], "card shows the split batch");
  assert.deepEqual(body.task.pendingAction.knownParams.commands, ["mkdir -p docs", "git add docs"]);
});

test("unsplittable compound command fails with plain-language error on the event and summary row", async () => {
  const env = makeEnv();
  const task = thread("chat-55555555-5555-4555-8555-555555555555");
  await createTaskRecord(env, task);
  const turnId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
  const res = await handleChat(chatReq("建文件", { threadId: task.taskId, turnId }), env, USER, {
    provider: providerFor([execCall("tc-redirect", ["mkdir -p docs && echo x > docs/a.md"])]),
    listSpecs: async () => SPECS,
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute"); },
  });
  const body = await res.json();
  assert.equal(body.approvalCard, undefined);
  const events = await listEvents(env, task);
  assert.ok(!events.some((e) => e.type === "tool.call.finished" && e.data.toolCallId === "tc-redirect"), "no failed step row for a regroup fragment");
  assert.ok(events.some((e) => e.type === "stream.warning" && e.data.toolCallId === "tc-redirect"), "system note instead");
  const ws = createWorkSummary({ api: { taskEventsUrl: () => "/e" }, EventSourceImpl: class { addEventListener() {} close() {} } });
  ws.track({ taskId: task.taskId, repo: REPO, status: "RUNNING", turnId }, { subscribe: false });
  for (const ev of events) ws.event(task.taskId, ev);
  const step = ws.state(task.taskId, turnId).steps.find((s) => s.toolCallId === "tc-redirect");
  assert.equal(step, undefined, "no summary step row for a regroup fragment");
});

test("expandCompoundCommand: only top-level && between valid simple commands splits", () => {
  assert.deepEqual(expandCompoundCommand("mkdir -p docs && echo hello").commands, ["mkdir -p docs", "echo hello"]);
  assert.deepEqual(expandCompoundCommand("git status").commands, ["git status"]);
  for (const bad of [
    "mkdir -p docs && echo x > docs/a.md",
    "git status | head -5",
    "git status; git branch",
    "git status || git branch",
    "echo \"a && b\"",
    "mkdir -p docs && rm -rf docs",
    "mkdir -p docs &&",
  ]) assert.equal(expandCompoundCommand(bad).ok, false, bad);
  assert.equal(validateCommandBatch(["mkdir -p docs && git status"]).ok, true);
  assert.deepEqual(validateCommandBatch(["mkdir -p docs && git status"]).commandStrings, ["mkdir -p docs", "git status"]);
});

test("ensureWriteBranch creates the auto branch from main only when missing", async () => {
  const created = [];
  const missing = await ensureWriteBranch({
    env: {}, repo: REPO, branch: "code/task-x", task: { taskId: "chat-x", userId: "u", repo: REPO },
    findBranchImpl: async () => null,
    getBranchImpl: async () => ({ commit: { sha: SHA } }),
    createBranchImpl: async (_e, _r, branch, sha) => { created.push([branch, sha]); return { branch, headSha: sha }; },
  });
  assert.equal(missing.created, true);
  assert.deepEqual(created, [["code/task-x", SHA]]);
  const existing = await ensureWriteBranch({
    env: {}, repo: REPO, branch: "code/task-x", task: { taskId: "chat-x", userId: "u", repo: REPO },
    findBranchImpl: async () => ({ commit: { sha: SHA } }),
    createBranchImpl: async () => { throw new Error("must_not_create_existing"); },
  });
  assert.equal(existing.created, false);
});

test("summary line is per turn: two turns never share steps or timer, history replay regroups", () => {
  const ws = createWorkSummary({ api: { taskEventsUrl: () => "/e" }, EventSourceImpl: class { addEventListener() {} close() {} } });
  const t0 = Date.parse("2026-12-27T22:00:00.000Z");
  ws.track({ taskId: "chat-1", repo: REPO, status: "RUNNING", turnId: "turn-1", createdAt: new Date(t0 - 84 * 60000).toISOString() }, { subscribe: false });
  ws.resetTurn("chat-1", { turnId: "turn-1", startedAt: t0 });
  ws.event("chat-1", { seq: 1, type: "tool.call.started", at: new Date(t0).toISOString(), data: { toolCallId: "tc-1", tool: "workspace_exec", commands: ["git branch"], turnId: "turn-1" } });
  ws.event("chat-1", { seq: 2, type: "tool.call.finished", at: new Date(t0 + 5000).toISOString(), data: { toolCallId: "tc-1", tool: "workspace_exec", ok: true, durationMs: 5000, turnId: "turn-1" } });
  // New turn an hour later: fresh row, timer from this turn, old row frozen.
  const t1 = t0 + 3600000;
  ws.resetTurn("chat-1", { turnId: "turn-2", startedAt: t1 });
  assert.equal(ws.hasWork("chat-1"), false, "new turn starts with no steps");
  assert.equal(ws.hasWork("chat-1", "turn-1"), true, "previous turn row is retained");
  ws.event("chat-1", { seq: 3, type: "tool.call.started", at: new Date(t1 + 1000).toISOString(), data: { toolCallId: "tc-2", tool: "workspace_exec", commands: ["mkdir -p docs"], turnId: "turn-2", timingStartedAtMs: t1, timingActiveMs: 1000 } });
  // Late event for turn-1 (approval decision) must not pollute turn-2.
  ws.event("chat-1", { seq: 4, type: "tool.call.finished", at: new Date(t1 + 2000).toISOString(), data: { toolCallId: "tc-1", tool: "workspace_exec", ok: true, durationMs: 5000, turnId: "turn-1" } });
  // Runner-style event without turnId routes by toolCallId to turn-2.
  ws.event("chat-1", { seq: 5, type: "command.started", at: new Date(t1 + 3000).toISOString(), data: { toolCallId: "tc-2", index: 0, command: "mkdir -p docs" } });
  const turn2 = ws.state("chat-1", "turn-2");
  assert.deepEqual(turn2.steps.map((s) => s.toolCallId), ["tc-2"], "turn-2 only counts its own actions");
  assert.equal(formatWorkSummaryText(turn2, t1 + 9000).label, "正在工作 9秒 · Ran mkdir -p docs",
    "timer runs from this turn's start, not the conversation's");
  const turn1 = ws.state("chat-1", "turn-1");
  assert.deepEqual(turn1.steps.map((s) => s.toolCallId), ["tc-1"]);

  // History replay into a fresh summary rebuilds one row per turn.
  const replay = [
    { seq: 1, type: "tool.call.started", at: new Date(t0).toISOString(), data: { toolCallId: "tc-1", tool: "workspace_exec", commands: ["git branch"], turnId: "turn-1" } },
    { seq: 2, type: "tool.call.finished", at: new Date(t0 + 5000).toISOString(), data: { toolCallId: "tc-1", tool: "workspace_exec", ok: true, durationMs: 5000, turnId: "turn-1" } },
    { seq: 3, type: "tool.call.started", at: new Date(t1).toISOString(), data: { toolCallId: "tc-2", tool: "workspace_exec", commands: ["mkdir -p docs"], turnId: "turn-2" } },
    { seq: 4, type: "tool.call.finished", at: new Date(t1 + 7000).toISOString(), data: { toolCallId: "tc-2", tool: "workspace_exec", ok: true, durationMs: 7000, turnId: "turn-2" } },
  ];
  assert.deepEqual([...groupEventsByTurn(replay).keys()], ["turn-1", "turn-2"]);
  const ws2 = createWorkSummary({ api: { taskEventsUrl: () => "/e" }, EventSourceImpl: class { addEventListener() {} close() {} } });
  ws2.track({ taskId: "chat-1", repo: REPO, status: "CHAT", lastTurnId: "turn-2", createdAt: new Date(t0 - 84 * 60000).toISOString() }, { subscribe: false });
  for (const ev of replay) ws2.event("chat-1", ev);
  assert.equal(ws2.state("chat-1", "turn-1").steps.length, 1);
  assert.equal(ws2.state("chat-1", "turn-2").steps.length, 1);
  const done2 = ws2.state("chat-1", "turn-2");
  done2.finishedAt = new Date(t1 + 7000).toISOString();
  assert.equal(formatWorkSummaryText(done2).label, "工作了7秒", "replayed turn timer starts at its first event");
});

test("model-split mkdir/echo-to-file/git status merges into ONE card; read-only leg does not run ahead", async () => {
  const env = makeEnv();
  const task = thread("chat-22222222-2222-4222-8222-222222222222");
  await createTaskRecord(env, task);
  const turnId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
  const calls = [
    execCall("tc-mkdir", ["mkdir -p docs"]),
    execCall("tc-echo", ['echo "exec loop probe 2026-12-27" > docs/exec-loop-probe-20261227.md']),
    execCall("tc-status", ["git status"]),
  ];
  const res = await handleChat(chatReq("创建探针文件然后看状态", { threadId: task.taskId, turnId }), env, USER, {
    provider: providerFor(calls),
    listSpecs: async () => SPECS,
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  assert.ok(body.approvalCard, "one full-batch approval card: " + JSON.stringify(body).slice(0,600));
  assert.deepEqual(body.approvalCard.commands, ["mkdir -p docs", "git status"]);
  assert.match(body.approvalCard.branch, /^code\/task-/);
  assert.ok(JSON.stringify(body.approvalCard).includes("docs/exec-loop-probe-20261227.md"));
  assert.equal(body.pendingAction.knownParams.fileWrites[0].content, "exec loop probe 2026-12-27");
});
