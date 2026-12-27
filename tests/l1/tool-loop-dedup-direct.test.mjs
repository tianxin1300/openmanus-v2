import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { runChatToolLoop } from "../../src/orchestrator/tool-loop.mjs";
import { ensureCallIds, foldToolCalls } from "../../src/orchestrator/tool-loop-dedup.mjs";
import { planDirectReadBatch, executeDirectReadBatch } from "../../src/workspace/direct-read.mjs";
import { deriveExecKeys } from "../../src/workspace/exec-idempotency.mjs";
import { executeWorkspaceTool, clearExecIdempotencyRegistry } from "../../src/workspace/executor.mjs";
import { buildTerminalToolSpec } from "../../src/tools/mcp-catalog.mjs";
import { sanitizeEvent } from "../../src/workflow/task-events.mjs";

const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };
const SHA = "a".repeat(40);
const SPECS = [
  { name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: {} } },
  { name: "list_branches", description: "List branches", inputSchema: { type: "object", properties: {} } },
  { name: "get_branch", description: "Get branch", inputSchema: { type: "object", properties: {} } },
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
  const tasks = new Map();
  const audits = new Map();
  envRef.env = {
    ...githubAppTestBindings([REPO]),
    MCP_DISPATCH_TOKEN: "test-token",
    MY_GITHUB_MCP: {
      async fetch(req) {
        const rpc = await req.json();
        const name = rpc.params?.name;
        const payload = name === "get_branch"
          ? { name: rpc.params.arguments.branch, commit: { sha: SHA } }
          : { ok: true };
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
      },
    },
    TASKS: {
      idFromName: (k) => k,
      get(k) {
        if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeStorage() }, envRef.env));
        const rec = tasks.get(k);
        return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
      },
    },
    AUDIT: {
      idFromName: (k) => k,
      get(k) {
        if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeStorage() }));
        const rec = audits.get(k);
        return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
      },
    },
  };
  return envRef.env;
}
async function listEvents(env, task) {
  const r = await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task-record/events?after=0");
  return (await r.json()).events || [];
}
function thread(taskId) {
  return { taskId, userId: USER.userId, repo: REPO, status: "CHAT", threadType: "chat", messages: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}
const mcpResult = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
function providerFromRounds(rounds) {
  let round = 0;
  return {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed(messages) {
      const next = rounds[Math.min(round, rounds.length - 1)];
      round += 1;
      return typeof next === "function" ? next(messages) : next;
    },
  };
}

test("foldToolCalls folds exact duplicates and ensureCallIds is deterministic", () => {
  const calls = ensureCallIds([
    { name: "get_pr", arguments: { pr_number: 1, repo: REPO } },
    { name: "get_pr", arguments: { repo: REPO, pr_number: 1 } },
    { id: "x1", name: "get_pr", arguments: { repo: REPO, pr_number: 2 } },
  ], { turnId: "turn-1", round: 0 });
  const again = ensureCallIds([{ name: "get_pr", arguments: { pr_number: 1, repo: REPO } }], { turnId: "turn-1", round: 0 });
  assert.equal(calls[0].id, again[0].id);
  assert.notEqual(calls[0].id, calls[1].id);
  const groups = foldToolCalls(calls);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].duplicates.length, 1);
});

test("deriveExecKeys is deterministic from turn+toolCall and requestId keeps relay shape", async () => {
  const a = await deriveExecKeys({ turnId: "turn-1", toolCallId: "tc-1" });
  const b = await deriveExecKeys({ turnId: "turn-1", toolCallId: "tc-1" });
  const c = await deriveExecKeys({ turnId: "turn-2", toolCallId: "tc-1" });
  assert.deepEqual(a, b);
  assert.notEqual(a.idempotencyKey, c.idempotencyKey);
  assert.match(a.requestId, /^mcp-[0-9a-f]{48}$/);
  assert.match(a.idempotencyKey, /^exec-[0-9a-f]{48}$/);
});

test("direct-read mapping: positives map to direct tools", () => {
  const plan = (cmds) => planDirectReadBatch(cmds, { repo: REPO, branch: "main" });
  assert.equal(plan(["git branch"]).steps[0].tool, "list_branches");
  assert.equal(plan(["git branch --show-current"]).steps[0].tool, "get_branch");
  assert.equal(plan(["git rev-parse HEAD"]).steps[0].tool, "get_branch");
  assert.deepEqual(plan(["git log -5 --oneline"]).steps[0].args, { repo: REPO, branch: "main", per_page: 5 });
  assert.equal(plan(["git show " + SHA]).steps[0].tool, "get_commit");
  assert.deepEqual(plan(["git diff main..feat/x --stat"]).steps[0].args, { repo: REPO, base: "main", head: "feat/x" });
  assert.equal(plan(["ls src"]).steps[0].tool, "list_directory");
  assert.equal(plan(["cat package.json"]).steps[0].tool, "get_file_range");
  assert.deepEqual(plan(["head -n 3 README.md"]).steps[0].args.end_line, 3);
  assert.equal(plan(["tail -n 3 README.md"]).steps[0].format, "file_tail");
  assert.equal(plan(["git branch", "ls"]).ok, true);
});

test("direct-read mapping: unmappable falls back, dangerous/sensitive blocked", () => {
  const plan = (cmds) => planDirectReadBatch(cmds, { repo: REPO, branch: "main" });
  assert.equal(plan(["git status"]).ok, false);
  assert.equal(plan(["git status"]).blocked, false);
  assert.equal(plan(["git branch", "git status"]).ok, false, "mixed batch falls back whole");
  assert.equal(plan(["grep -r foo src"]).blocked, false);
  assert.equal(plan(["git diff"]).blocked, false, "worktree diff not direct");
  assert.equal(plan(["git log --output=/tmp/x"]).blocked, true);
  assert.equal(plan(["cat config/credentials.json"]).blocked, true);
  assert.equal(plan(["cat ../secret.txt"]).blocked, true);
  assert.equal(plan(["cat /etc/passwd"]).blocked, true);
  assert.equal(plan(["ls .git"]).blocked, true);
  assert.equal(plan(["cat cert.pem"]).blocked, true);
  assert.equal(plan(["git branch --contains HEAD"]).ok, false);
});

test("executeDirectReadBatch formats branch list and reports head sha + timing", async () => {
  const plan = planDirectReadBatch(["git branch"], { repo: REPO, branch: "main" });
  const started = Date.now();
  const out = await executeDirectReadBatch({
    env: {}, plan, repo: REPO, branch: "main", scope: {},
    callTool: async (_e, name) => {
      assert.equal(name, "list_branches");
      return mcpResult([{ name: "main", commit: { sha: SHA } }, { name: "feat/x", commit: { sha: "b".repeat(40) } }]);
    },
  });
  assert.match(out.output, /\* main/);
  assert.equal(out.headSha, SHA);
  assert.ok(Date.now() - started < 1000, "mock-downstream server overhead must be far below 1 minute");
});

test("same-round duplicates execute once and each id gets a deduplicated result", async () => {
  const env = makeEnv();
  const task = thread("chat-dedup-round");
  await createTaskRecord(env, task);
  const calls = [];
  let execCalls = 0;
  const provider = providerFromRounds([
    { text: "", tool_calls: [
      { id: "a1", name: "get_pr", arguments: { repo: REPO, pr_number: 7 } },
      { id: "a2", name: "get_pr", arguments: { pr_number: 7, repo: REPO } },
      { id: "b1", name: "workspace_exec", arguments: { commands: ["git branch"] } },
      { id: "b2", name: "workspace_exec", arguments: { commands: ["git branch"] } },
    ] },
    (messages) => {
      const toolMsgs = messages.filter((m) => m.role === "tool");
      assert.equal(toolMsgs.length, 4);
      assert.match(toolMsgs.find((m) => m.tool_call_id === "a2").content, /"deduplicated":true/);
      assert.match(toolMsgs.find((m) => m.tool_call_id === "b2").content, /"deduplicated":true/);
      return { text: "done", tool_calls: [] };
    },
  ]);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: task, canonicalThread: task, provider,
    message: "查 PR 和分支", turnId: "turn-dedup",
    persist: async ({ reply }) => ({ ...task, reply }),
    listSpecs: async () => SPECS,
    executeWorkspace: async () => { execCalls += 1; return { ok: true, status: "completed", logs: [] }; },
    callTool: async (_e, name) => {
      calls.push(name);
      if (name === "get_pr") return mcpResult({ number: 7, state: "open" });
      if (name === "list_branches") return mcpResult([{ name: "main", commit: { sha: SHA } }]);
      throw new Error("unexpected:" + name);
    },
  });
  const body = await res.json();
  assert.equal(body.reply, "done");
  assert.deepEqual(calls.sort(), ["get_pr", "list_branches"]);
  assert.equal(execCalls, 0, "git branch must not reach the Runner");
  assert.equal(body.toolCalls.filter((c) => c.deduplicated).length, 2);
  const events = await listEvents(env, task);
  assert.equal(events.filter((e) => e.type === "command.started").length, 1, "only one Ran row");
  assert.equal(events.filter((e) => e.type === "tool.call.deduplicated").length, 2);
  const finished = events.find((e) => e.type === "tool.call.finished" && e.data.tool === "workspace_exec" && !e.data.deduplicated);
  assert.equal(finished.data.execution_path, "direct_api");
  assert.equal(finished.data.read_only, true);
  assert.equal(finished.data.before_sha, SHA);
  assert.equal(finished.data.after_sha, SHA);
  assert.equal(typeof finished.data.durationMs, "number");
  assert.equal(typeof finished.data.model_ms, "number");
  assert.equal(typeof finished.data.dispatch_ms, "number");
  assert.equal(typeof finished.data.downstream_ms, "number");
});

test("cross-round identical reads execute again for real (no read cache)", async () => {
  const env = makeEnv();
  const task = thread("chat-dedup-cache");
  await createTaskRecord(env, task);
  const calls = [];
  const provider = providerFromRounds([
    { text: "", tool_calls: [{ id: "r1", name: "workspace_exec", arguments: { commands: ["git branch --show-current"] } }] },
    { text: "", tool_calls: [{ id: "r2", name: "workspace_exec", arguments: { commands: ["git branch --show-current"] } }] },
    (messages) => {
      const second = messages.filter((m) => m.role === "tool").at(-1);
      assert.doesNotMatch(second.content, /"cached":true/);
      assert.match(second.content, /main/);
      return { text: "main", tool_calls: [] };
    },
  ]);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: task, canonicalThread: task, provider,
    message: "当前分支", turnId: "turn-cache",
    persist: async ({ reply }) => ({ ...task, reply }),
    listSpecs: async () => SPECS,
    executeWorkspace: async () => { throw new Error("runner_must_not_run"); },
    callTool: async (_e, name, args) => { calls.push(name); return mcpResult({ name: args.branch, commit: { sha: SHA } }); },
  });
  const body = await res.json();
  assert.equal(body.reply, "main");
  assert.deepEqual(calls, ["get_branch", "get_branch"], "second round must really execute again");
  assert.equal(body.toolCalls.length, 2);
  assert.ok(body.toolCalls.every((c) => !c.cached && !c.deduplicated));
  const events = await listEvents(env, task);
  assert.equal(events.filter((e) => e.type === "command.started").length, 2, "each real execution gets its own Ran row");
  assert.equal(events.filter((e) => e.type === "tool.call.deduplicated").length, 0);
});

test("direct failure does not silently fall back to the Runner", async () => {
  const env = makeEnv();
  const task = thread("chat-direct-fail");
  await createTaskRecord(env, task);
  let execCalls = 0;
  const provider = providerFromRounds([
    { text: "", tool_calls: [{ id: "f1", name: "workspace_exec", arguments: { commands: ["git branch"] } }] },
  ]);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: task, canonicalThread: task, provider,
    message: "分支", turnId: "turn-fail",
    persist: async ({ reply }) => ({ ...task, reply }),
    listSpecs: async () => SPECS,
    executeWorkspace: async () => { execCalls += 1; return { ok: true, status: "completed", logs: ["main"] }; },
    callTool: async () => { throw new Error("github_api_http_500"); },
  });
  const body = await res.json();
  assert.equal(execCalls, 0);
  assert.match(body.reply, /这条命令没跑成功/);
});

test("unmappable read-only batch falls back to Runner; sensitive path is blocked", async () => {
  const env = makeEnv();
  const task = thread("chat-fallback");
  await createTaskRecord(env, task);
  let execCalls = 0;
  const provider = providerFromRounds([
    { text: "", tool_calls: [{ id: "s1", name: "workspace_exec", arguments: { commands: ["git status"] } }] },
    { text: "clean", tool_calls: [] },
  ]);
  const res = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: task, canonicalThread: task, provider,
    message: "状态", turnId: "turn-fallback",
    persist: async ({ reply }) => ({ ...task, reply }),
    listSpecs: async () => SPECS,
    executeWorkspace: async (input) => {
      execCalls += 1;
      assert.equal(input.principal.capabilitySet.includes("workspace:exec"), false, "helper must not self-grant workspace:exec");
      assert.match(input.idempotencyKey, /^exec-[0-9a-f]{48}$/);
      assert.equal(input.turnId, "turn-fallback");
      return { ok: true, status: "completed", logs: ["clean"], before_sha: SHA, after_sha: SHA };
    },
    callTool: async () => { throw new Error("direct_must_not_run"); },
  });
  const body = await res.json();
  assert.equal(execCalls, 1);
  assert.equal(body.toolCalls[0].executionPath, "runner");

  const task2 = thread("chat-blocked-sensitive");
  await createTaskRecord(env, task2);
  const res2 = await runChatToolLoop({
    env, user: USER, repo: REPO, chatTask: task2, canonicalThread: task2,
    provider: providerFromRounds([{ text: "", tool_calls: [{ id: "x1", name: "workspace_exec", arguments: { commands: ["cat config/credentials.json"] } }] }]),
    message: "读凭据", turnId: "turn-blocked",
    persist: async ({ reply }) => ({ ...task2, reply }),
    listSpecs: async () => SPECS,
    executeWorkspace: async () => { execCalls += 1; return { ok: true, status: "completed", logs: [] }; },
    callTool: async () => { throw new Error("direct_must_not_run"); },
  });
  const body2 = await res2.json();
  assert.equal(execCalls, 1, "blocked batch must not reach Runner or direct API");
  assert.match(body2.reply, /这条命令没跑成功/);
  assert.equal(body2.reply.includes('direct_read_blocked'), false);
});

test("executor idempotency: same key+args replays, same key+different args is 409", async () => {
  clearExecIdempotencyRegistry();
  const env = makeEnv();
  const task = { taskId: "task-idem-1", userId: USER.userId, repo: REPO, branch: "main", ref: "main", workspaceSnapshots: [] };
  await createTaskRecord(env, { ...task, status: "CHAT", messages: [] });
  const principal = { userId: USER.userId, actorId: USER.userId, actorType: "user", capabilitySet: ["github:read"] };
  let dispatches = 0;
  const runnerDispatch = async (payload) => {
    dispatches += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { status: "completed", afterSha: SHA, changedPaths: [], logs: ["clean"], requestId: payload.requestId };
  };
  const input = {
    env, principal, task, toolName: "workspace_exec",
    args: { commands: ["git status"] }, agentProvider: "agent",
    toolCallId: "tc-idem", turnId: "turn-idem", runnerDispatch,
  };
  const [first, second] = await Promise.all([executeWorkspaceTool(input), executeWorkspaceTool({ ...input })]);
  assert.equal(dispatches, 1, "concurrent same-key calls dispatch once");
  assert.equal(first.ok, true);
  assert.equal(second.deduplicated, true);
  assert.equal(first.request_id, second.request_id);
  const derived = await deriveExecKeys({ turnId: "turn-idem", toolCallId: "tc-idem" });
  assert.equal(first.request_id, derived.requestId);
  assert.equal(first.idempotency_key, derived.idempotencyKey);
  const conflict = await executeWorkspaceTool({ ...input, args: { commands: ["git diff"] } });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.error, "idempotency_key_conflict");
  assert.equal(dispatches, 1);
  clearExecIdempotencyRegistry();
});

test("terminal spec is the single workspace_exec schema and keeps deduplicated events", () => {
  const spec = buildTerminalToolSpec();
  assert.match(spec.description, /explicitly asks to run a command/);
  assert.equal(spec.inputSchema.properties.commands.minItems, 1);
  assert.equal(spec.inputSchema.properties.commands.maxItems, 20);
  assert.equal(spec.inputSchema.properties.commands.items.maxLength, 512);
  assert.equal(spec.inputSchema.properties.timeout_ms.maximum, 300000);
  assert.equal(spec.inputSchema.properties.command, undefined, "no legacy singular command field");
  const event = sanitizeEvent({ type: "tool.call.deduplicated", data: { toolCallId: "x", deduplicated: true, durationMs: 0 } });
  assert.equal(event.type, "tool.call.deduplicated");
  assert.equal(event.data.deduplicated, true);
});

test("executor alreadyStarted waits for terminal state instead of ok:false", async () => {
  clearExecIdempotencyRegistry();
  const env = makeEnv();
  const mcpNames = [];
  const innerFetch = env.MY_GITHUB_MCP.fetch.bind(env.MY_GITHUB_MCP);
  env.MY_GITHUB_MCP = { async fetch(req) { const clone = req.clone(); mcpNames.push((await clone.json()).params?.name); return innerFetch(req); } };
  const task = { taskId: "task-idem-2", userId: USER.userId, repo: REPO, branch: "main", ref: "main", workspaceSnapshots: [] };
  await createTaskRecord(env, { ...task, status: "CHAT", messages: [] });
  const derived = await deriveExecKeys({ turnId: "turn-idem-2", toolCallId: "tc-idem-2" });
  const stub = taskRecordStub(env, USER.userId, REPO, task.taskId);
  const start = await stub.fetch("https://task.internal/workspace-exec/start", {
    method: "POST",
    body: JSON.stringify({ taskId: task.taskId, repo: REPO, toolCallId: "tc-idem-2", requestId: derived.requestId, branch: "main", snapshotSha: SHA, timeoutMs: 10000, readOnly: true }),
  });
  assert.equal(start.ok, true);
  setTimeout(() => {
    stub.fetch("https://task.internal/workspace-exec/finish", {
      method: "POST", body: JSON.stringify({ toolCallId: "tc-idem-2", status: "completed" }),
    }).catch(() => {});
  }, 300);
  const res = await executeWorkspaceTool({
    env, task, toolName: "workspace_exec",
    principal: { userId: USER.userId, actorId: USER.userId, actorType: "user", capabilitySet: ["github:read"] },
    args: { commands: ["git status"], timeout_ms: 10000 }, agentProvider: "agent",
    toolCallId: "tc-idem-2", turnId: "turn-idem-2",
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.status, "completed");
  assert.equal(res.deduplicated, true);
  assert.equal(mcpNames.includes("dispatch_workflow"), false, "replay must not re-dispatch the Runner");
  clearExecIdempotencyRegistry();
});
