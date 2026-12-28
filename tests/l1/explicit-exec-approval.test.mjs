import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord, assignMessageSeq } from "../../src/workflow/task-record.mjs";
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
import { parseExplicitExecIntent } from "../../src/orchestrator/explicit-exec-intent.mjs";
import { OpenAICompatibleProvider } from "../../src/providers/openai-compatible.mjs";
import { GeminiProvider } from "../../src/providers/gemini.mjs";
import { AnthropicProvider } from "../../src/providers/anthropic.mjs";
import { buildTerminalToolSpec, classifyMcpTool } from "../../src/tools/mcp-catalog.mjs";
import { createTaskState, reduceTaskEvent } from "../../frontend/js/task-panel.mjs";
import { messageAtFromResult } from "../../frontend/js/messages.mjs";

const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access",
  capabilitySet: ["chat:send", "task:read", "task:create", "task:approve", "task:advance", "audit:append", "provider:invoke", "workspace:exec"] };
const SHA = "a".repeat(40);
const SPECS = [
  { name: "list_branches", description: "List branches", inputSchema: { type: "object", properties: { repo: { type: "string" } } } },
  { name: "get_branch", description: "Get branch", inputSchema: { type: "object", properties: { repo: { type: "string" }, branch: { type: "string" } } } },
  { name: "blob_upload_start", description: "Start blob upload", inputSchema: { type: "object", properties: { repo: { type: "string" }, path: { type: "string" } } } },
  { name: "blob_upload_append", description: "Append blob chunk", inputSchema: { type: "object", properties: { repo: { type: "string" }, upload_id: { type: "string" } } } },
  { name: "blob_upload_finalize", description: "Finalize blob upload", inputSchema: { type: "object", properties: { repo: { type: "string" }, upload_id: { type: "string" } } } },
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
const summaryProvider = (onRound0) => ({
  async complete() { return "done"; },
  async completeDetailed(messages, options = {}) {
    if (messages.some((m) => m.role === "tool")) return { text: "done", tool_calls: [] };
    return onRound0(messages, options);
  },
});

test("explicit exec intent: only unambiguous execution requests force workspace_exec", () => {
  for (const [msg, cmds] of [
    ["git branch", ["git branch"]],
    ["$ git status", ["git status"]],
    ["`git log -5`", ["git log -5"]],
    ["执行 git branch", ["git branch"]],
    ["帮我跑一下 `git status`", ["git status"]],
    ["跑一下 git branch --show-current", ["git branch --show-current"]],
    ["执行一下 git branch --show-current", ["git branch --show-current"]],
    ["run git log -5", ["git log -5"]],
    ["git status\ngit branch", ["git status", "git branch"]],
    ["```\ngit branch\n```", ["git branch"]],
  ]) assert.deepEqual(parseExplicitExecIntent(msg)?.commands, cmds, msg);
  for (const msg of [
    "git branch 是什么意思", "为什么 git branch 显示 main？", "不要执行 git branch",
    "如果执行 git branch 会怎样", "运行测试", "你好", "帮我看看这个仓库的分支情况",
    "git branch?", "解释一下 git status 的输出",
  ]) assert.equal(parseExplicitExecIntent(msg), null, msg);
});

test("provider wire formats carry the forced workspace_exec tool choice (OpenAI/Gemini/Anthropic)", async () => {
  const originalFetch = globalThis.fetch;
  const bodies = [];
  const tools = [buildTerminalToolSpec()];
  const toolChoice = { name: "workspace_exec" };
  try {
    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return Response.json({ choices: [{ message: { content: "", tool_calls: [{ id: "c1", function: { name: "workspace_exec", arguments: "{\"commands\":[\"git branch\"]}" } }] } }] });
    };
    await new OpenAICompatibleProvider("groq", "k", "m").completeDetailed([{ role: "user", content: "git branch" }], { tools, toolChoice });
    assert.deepEqual(bodies.at(-1).tool_choice, { type: "function", function: { name: "workspace_exec" } });

    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: "workspace_exec", args: { commands: ["git branch"] } } }] } }] });
    };
    await new GeminiProvider("k").completeDetailed([{ role: "user", content: "git branch" }], { tools, toolChoice });
    assert.deepEqual(bodies.at(-1).toolConfig, { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["workspace_exec"] } });

    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return Response.json({ content: [{ type: "tool_use", id: "c1", name: "workspace_exec", input: { commands: ["git branch"] } }] });
    };
    await new AnthropicProvider("k").completeDetailed([{ role: "user", content: "git branch" }], { tools, toolChoice });
    assert.deepEqual(bodies.at(-1).tool_choice, { type: "tool", name: "workspace_exec" });
  } finally { globalThis.fetch = originalFetch; }
});

test("three consecutive 'git branch' turns each really call workspace_exec with one summary row", async () => {
  const env = makeEnv();
  const task = thread("chat-11111111-1111-4111-8111-111111111111");
  await createTaskRecord(env, task);
  let listBranchesCalls = 0;
  const modelCalls = [];
  // Explicit commands skip the round-0 model call entirely: the server
  // narrates, synthesizes workspace_exec, and the model only writes the
  // slim report round (no tools, capped tokens).
  const provider = {
    async complete() { return "done"; },
    async completeDetailed(messages, options = {}) {
      modelCalls.push({ hasToolResult: messages.some((m) => m.role === "tool"), tools: options.tools, maxTokens: options.maxTokens, toolChoice: options.toolChoice });
      return { text: "当前在 main 分支。", tool_calls: [] };
    },
  };
  const turnIds = [
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
  ];
  const toolCallIds = [];
  for (const turnId of turnIds) {
    const res = await handleChat(chatReq("git branch", { threadId: task.taskId, turnId }), env, USER, {
      provider,
      listSpecs: async () => SPECS,
      callTool: async (_e, name) => {
        if (name === "list_branches") { listBranchesCalls += 1; return mcpResult([{ name: "main", commit: { sha: SHA } }]); }
        return mcpResult({ name: "main", commit: { sha: SHA } });
      },
      executeWorkspace: async () => { throw new Error("runner_must_not_run"); },
    });
    const body = await res.json();
    assert.equal(body.toolCalls.length, 1, "exactly one tool call per explicit-command turn");
    assert.equal(body.toolCalls[0].tool, "workspace_exec");
    assert.equal(body.toolCalls[0].ok, true);
    toolCallIds.push(body.toolCalls[0].toolCallId);
  }
  assert.equal(listBranchesCalls, 3, "list_branches really executed once per turn, never cached across turns");
  assert.equal(modelCalls.length, 3, "exactly one model call per turn: the report round, zero round-0 calls");
  for (const call of modelCalls) {
    assert.equal(call.hasToolResult, true);
    assert.equal(call.tools, undefined, "report round mounts no tools");
    assert.equal(call.maxTokens, 384);
    assert.equal(call.toolChoice, undefined, "tool_choice forcing is gone");
  }
  assert.equal(new Set(toolCallIds).size, 3);
  for (const id of toolCallIds) assert.ok(id.startsWith("tc-explicit-"), id);
  const events = await listEvents(env, task);
  // Server narration delta lands before the first tool event of each turn.
  const firstDelta = events.findIndex((e) => e.type === "assistant.delta");
  const firstTool = events.findIndex((e) => e.type.startsWith("tool.call."));
  assert.ok(firstDelta >= 0 && firstDelta < firstTool, "narration delta precedes tool events");
  assert.match(events[firstDelta].data.text, /当前分支/);
  const state = createTaskState({ taskId: task.taskId, repo: REPO, status: "CHAT" });
  for (const ev of events) reduceTaskEvent(state, ev);
  for (const id of toolCallIds) {
    const rows = state.steps.filter((s) => s.toolCallId === id);
    assert.equal(rows.length, 1, "one dynamic summary row per tool_call_id: " + id);
    assert.equal(rows[0].title, "git branch");
    assert.equal(rows[0].status, "completed");
    assert.equal(typeof rows[0].durationMs, "number", "fast path records real duration");
  }
  const stored = await (await taskRecordStub(env, USER.userId, REPO, task.taskId).fetch("https://task-record.internal/get")).json();
  assert.ok(stored.messages.length >= 6);
  for (const m of stored.messages) assert.ok(Number.isFinite(Date.parse(m.at)), "every message has a real at");
  console.log("three-turn tool_call_id evidence:", toolCallIds.join(", "));
});

test("read-only command + patch_blob_sha goes to approval and approval passes the whole batch through", async () => {
  const env = makeEnv();
  const task = thread("chat-22222222-2222-4222-8222-222222222222", { branch: "code/task-1" });
  await createTaskRecord(env, task);
  const patchSha = "b".repeat(40);
  const commands = ["git status", "node scripts/cp.mjs"];
  let executed = null;
  const provider = summaryProvider(() => ({
    text: "",
    tool_calls: [{ id: "tc-patch-1", name: "workspace_exec", arguments: { commands, patch_blob_sha: patchSha, timeout_ms: 60000 } }],
  }));
  const res = await handleChat(chatReq("应用这个补丁", { threadId: task.taskId, turnId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1" }), env, USER, {
    provider,
    listSpecs: async () => SPECS,
    getBranchImpl: async () => ({ commit: { sha: SHA } }),
    callTool: async () => mcpResult({ name: "code/task-1", commit: { sha: SHA } }),
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  assert.equal(body.approvalCard.toolName, "workspace_exec");
  for (const c of commands) assert.ok(body.approvalCard.detail.includes(c), "card shows every command: " + c);
  assert.ok(body.approvalCard.detail.includes(patchSha), "card shows patch_blob_sha");
  assert.deepEqual(body.approvalCard.commands, commands);
  assert.equal(body.approvalCard.patch_blob_sha, patchSha);
  assert.equal(body.task.pendingAction.knownParams.patchBlobSha, patchSha);
  assert.deepEqual(body.task.pendingAction.knownParams.commands, commands);
  assert.equal(body.task.pendingAction.highImpact, true, "high-impact judged on the whole batch, not the first command");

  const req = approvalReq(task.taskId, body.approvalCard.actionId);
  let ensuredBranch = null;
  const decided = await decideTaskApproval(task.taskId, req, new URL(req.url), env, USER, {
    provider: summaryProvider(() => ({ text: "ok", tool_calls: [] })),
    ensureWriteBranch: async ({ branch }) => { ensuredBranch = branch; return { branch, headSha: SHA, created: false, verified: true }; },
    executeWorkspace: async (input) => { executed = input; return { ok: true, logs: ["done"], afterSha: SHA }; },
  });
  assert.equal(ensuredBranch, "code/task-1", "bound branch ensured+read-back before batch executes");
  const decidedBody = await decided.json();
  assert.deepEqual(executed.args.commands, commands, "approval executes the whole batch");
  assert.equal(executed.args.patch_blob_sha, patchSha, "patch_blob_sha reaches the executor");
  assert.equal(executed.args.timeout_ms, 60000);
  assert.equal(executed.toolCallId, "tc-patch-1", "approval keeps the original tool_call_id");
  const events = await listEvents(env, task);
  const state = createTaskState({ taskId: task.taskId, repo: REPO, status: "CHAT" });
  for (const ev of events) reduceTaskEvent(state, ev);
  assert.equal(state.steps.filter((s) => s.toolCallId === "tc-patch-1").length, 1, "approval updates the same summary row");
});

test("blob upload tools approved through the real entry carry {user, task, repo} scope", async () => {
  const cases = [
    ["blob_upload_start", { repo: REPO, path: "big.bin", total_size: 10 }],
    ["blob_upload_append", { repo: REPO, upload_id: "up-1", offset: 0, data_base64: "aGk=" }],
    ["blob_upload_finalize", { repo: REPO, upload_id: "up-1" }],
  ];
  for (const [index, [tool, args]] of cases.entries()) {
    const env = makeEnv();
    const task = thread("chat-33333333-3333-4333-8333-33333333333" + index, { branch: "code/task-1" });
    await createTaskRecord(env, task);
    const scopes = [];
    const provider = summaryProvider(() => ({ text: "", tool_calls: [{ id: "tc-blob-" + index, name: tool, arguments: args }] }));
    const res = await handleChat(chatReq("上传文件", { threadId: task.taskId, turnId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc" + index }), env, USER, {
      provider,
      listSpecs: async () => SPECS,
      getBranchImpl: async () => ({ commit: { sha: SHA } }),
      callTool: async () => { throw new Error("must_not_call_before_approval"); },
    });
    const body = await res.json();
    assert.equal(body.approvalCard.toolName, tool, tool + " requires approval");
    const req = approvalReq(task.taskId, body.approvalCard.actionId);
  const decided = await decideTaskApproval(task.taskId, req, new URL(req.url), env, USER, {
      provider: summaryProvider(() => ({ text: "ok", tool_calls: [] })),
      callTool: async (_e, name, callArgs, scope) => { scopes.push({ name, callArgs, scope }); return mcpResult({ upload_id: "up-1", ok: true }); },
    });
    assert.equal((await decided.json()).decision, "approve");
    assert.equal(scopes.length, 1, tool + " executed once after approval");
    const { scope, callArgs } = scopes[0];
    assert.equal(scope.user.userId, USER.userId);
    assert.equal(scope.repo, REPO);
    assert.equal(scope.task.repo, REPO);
    assert.equal(scope.task.userId, USER.userId);
    assert.equal(callArgs.repo, REPO);
  }
});

test("direct_main_write is not mounted to chat; singular command argument is rejected, not compat-mapped", async () => {
  assert.equal(classifyMcpTool("direct_main_write"), "forbidden");
  const env = makeEnv();
  const task = thread("chat-44444444-4444-4444-8444-444444444444");
  await createTaskRecord(env, task);
  const provider = summaryProvider(() => ({
    text: "",
    tool_calls: [{ id: "tc-legacy", name: "workspace_exec", arguments: { command: "git branch" } }],
  }));
  const res = await handleChat(chatReq("看看分支", { threadId: task.taskId, turnId: "dddddddd-dddd-4ddd-8ddd-ddddddddddd1" }), env, USER, {
    provider,
    listSpecs: async () => SPECS,
    callTool: async () => mcpResult([]),
    executeWorkspace: async () => { throw new Error("must_not_execute"); },
  });
  const body = await res.json();
  assert.equal(body.toolCalls[0].ok, false);
  assert.match(body.toolCalls[0].error, /workspace_exec_unknown_argument:command/);
  const events = await listEvents(env, task);
  assert.ok(!events.some((e) => e.type === "tool.call.finished" && e.data.toolCallId === "tc-legacy"), "regrouped fragment gets no failed step row"); assert.ok(events.some((e) => e.type === "stream.warning" && e.data.toolCallId === "tc-legacy"), "system note instead");
});

test("every persisted message carries a real at; frontend takes the server reply timestamp", () => {
  const stamped = assignMessageSeq([
    { role: "user", content: "hi" },
    { role: "assistant", content: "yo", at: "2026-01-01T00:00:00.000Z" },
    { role: "assistant", content: "bad", at: "not-a-date" },
  ], "2026-12-27T20:19:00.000Z");
  assert.equal(stamped[0].at, "2026-12-27T20:19:00.000Z");
  assert.equal(stamped[1].at, "2026-01-01T00:00:00.000Z", "existing real at is preserved");
  assert.equal(stamped[2].at, "2026-12-27T20:19:00.000Z");
  const result = { task: { messages: [
    { role: "assistant", content: "old", at: "2026-01-01T00:00:00.000Z", turnId: "t0" },
    { role: "assistant", content: "new", at: "2026-12-27T20:21:00.000Z", turnId: "t1" },
  ] } };
  assert.equal(messageAtFromResult(result, "t1"), "2026-12-27T20:21:00.000Z");
  assert.equal(messageAtFromResult({}, "t1"), "");
});
