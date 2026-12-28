// Persistent chat loop, segment 2 (resume): approval decisions feed
// the tool result back into the durable turn and auto-resume the
// report round; failures retry from the failed step; attempt/step
// budgets land failed loudly. Split from persistent-chat-loop.test
// .mjs only for the 500-line budget. Names carry invariant numbers.
import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { getTaskRecord, updateTaskRecord, taskRecordStub, taskObjectKey } from "../../src/workflow/task-store.mjs";
import { handleChat } from "../../src/orchestrator/entry.mjs";
import { advanceChatTurn, retryChatTurn } from "../../src/orchestrator/chat-loop-runner.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
import { decideTaskApproval as decideTaskApprovalRaw, retryTaskChatTurn } from "../../src/orchestrator/approval-decision.mjs";
const decideTaskApproval = async (...args) => settleQueuedChat(args[3], await decideTaskApprovalRaw(...args));
import { handleRunningTaskMessage } from "../../src/orchestrator/running-message.mjs";
import { cancelTask } from "../../src/orchestrator/tasks.mjs";
import { createApprovalCardElement, createApprovalDecisionHandler } from "../../frontend/js/approval-card.mjs";
import { createChatTurnRetryHandler } from "../../frontend/js/task-actions.mjs";
import { clearProviderNegativeCache } from "../../src/providers/router.mjs";
const REPO = "org-a/repo-a";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access", email: "owner@example.com" };
const SHA = "b".repeat(40);
const SPECS = [
  { name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
  { name: "close_pr", description: "Close PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } },
];
function makeStorage() {
  const values = new Map();
  return {
    values,
    async get(k) { return values.has(k) ? structuredClone(values.get(k)) : undefined; },
    async put(k, v) { values.set(k, structuredClone(v)); },
    async delete(k) { return values.delete(k); },
    async setAlarm() {}, async deleteAlarm() {},
  };
}
function makeEnv(extra = {}) {
  clearProviderNegativeCache();
  const env = {
    ...githubAppTestBindings([REPO]), ...extra,
    PROVIDER: "groq", GROQ_KEYS: "k-groq", OPENROUTER_KEYS: "k-or",
    MCP_DISPATCH_TOKEN: "test-mcp-token",
    MY_GITHUB_MCP: { fetch: async (req) => {
      const b = await req.json().catch(() => ({}));
      return Response.json({ jsonrpc: "2.0", id: b.id ?? 1, result: b.method === "tools/list" ? { tools: SPECS } : { ok: true } });
    } },
  };
  const tasks = new Map(), audits = new Map();
  env.TASKS = { idFromName: (k) => k, get(k) {
    if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeStorage() }, env));
    const rec = tasks.get(k);
    return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
  } };
  env.AUDIT = { idFromName: (k) => k, get(k) {
    if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeStorage() }));
    const rec = audits.get(k);
    return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
  } };
  env._tasks = tasks;
  return env;
}
const chatRequest = (body) => new Request("https://v2.example.com/api/chat", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const readEvents = async (env, task) =>
  (await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task.internal/events?after=0")).json();
const approvalRequest = (threadId, body) => {
  const url = new URL("https://v2.example.com/api/tasks/" + threadId + "/approval?repo=" + encodeURIComponent(REPO));
  return { url, req: new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) };
};
// Model turn that pops a workspace_exec write card in round 1 and
// reports from the tool result in round 2.
function writeCardProvider(seen) {
  let round = 0;
  return {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async complete() { seen.narrationCalls += 1; return "不该被调用的中间叙述"; },
    async completeDetailed(messages) {
      round += 1; seen.rounds.push(round);
      if (round === 1) return { text: "我来建这个文件。", tool_calls: [{ id: "tc-write-1", name: "workspace_exec", arguments: { commands: ["git add docs/a.md", "git status"], fileWrites: [{ path: "docs/a.md", content: "hello\n" }] } }] };
      seen.reportMessages = messages;
      const tool = messages.find((m) => m.role === "tool");
      if (tool?.content.includes("approval_rejected")) return { text: "已拒绝执行，未对仓库做任何修改。", tool_calls: [] };
      const parsed = JSON.parse(tool?.content || "{}");
      return { text: "文件已提交到分支「" + parsed.branch + "」，commit " + parsed.after_sha + "。", tool_calls: [] };
    },
  };
}
async function popWriteCard(env, seen, deps = {}) {
  const provider = writeCardProvider(seen);
  const res = await handleChat(chatRequest({ message: "新建文件 docs/a.md 并提交", repo: REPO }), env, USER, {
    provider, listSpecs: async () => SPECS, ...deps,
  });
  assert.equal(res.status, 202);
  const { threadId } = await res.json();
  const stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "awaiting_approval");
  const record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "awaiting_approval");
  return { provider, threadId, record };
}
const execStub = (seen) => async (input) => {
  seen.execRuns += 1;
  return { ok: true, status: "completed", logs: ["done"], before_sha: "a".repeat(40), after_sha: SHA, changed_paths: ["docs/a.md"], branch: input.task.branch };
};
test("铁律四/六 model approve auto-resumes report round: tool result in messages, reply carries branch+SHA, no new user message", async () => {
  const env = makeEnv();
  const seen = { rounds: [], narrationCalls: 0, execRuns: 0 };
  const { provider, threadId, record } = await popWriteCard(env, seen);
  const branch = record.pendingAction.knownParams.branch;
  assert.match(branch, /^code\/task-/);
  const { url, req } = approvalRequest(threadId, { actionId: record.pendingAction.actionId, decision: "approve" });
  const decided = await decideTaskApprovalRaw(threadId, req, url, env, USER, {
    provider, executeWorkspace: execStub(seen), ensureWriteBranch: async () => ({}),
    callTool: async (_e, name, args) => {
      if (name === "blob_upload_start") return { content: [{ type: "text", text: JSON.stringify({ upload_id: "b1" }) }] };
      if (name === "blob_upload_append") return { content: [{ type: "text", text: JSON.stringify({ received_size: args.chunk.length }) }] };
      if (name === "blob_upload_finalize") return { content: [{ type: "text", text: JSON.stringify({ upload_id: args.upload_id, sha: "c".repeat(40), size_bytes: 1 }) }] };
      return { content: [{ type: "text", text: "{}" }] };
    },
  });
  assert.equal(decided.status, 202, await decided.clone().text());
  const body = await decided.json();
  assert.equal(body.resumed, true); assert.equal(body.chatTurnState, "executing");
  assert.equal(seen.narrationCalls, 0, "no interim narration model call; report round narrates");
  let after = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(after.chatTurn.state, "executing", "awaiting -> executing on approval ack"); assert.equal(seen.execRuns, 0, "ack before execution");
  const execStepped = await advanceChatTurn(env, after); assert.equal(execStepped.outcome, "suspended", "alarm executes, report owed");
  after = await getTaskRecord(env, USER.userId, REPO, threadId);
  const toolMsg = after.chatTurn.messages.find((m) => m.role === "tool" && m.tool_call_id === "tc-write-1");
  assert.ok(toolMsg, "execution result appended as tool message"); assert.ok(toolMsg.content.includes(SHA) && toolMsg.content.includes(branch));
  assert.equal(after.chatTurn.executedCalls[0].awaitingApproval, false); assert.equal(after.chatTurn.executedCalls[0].ok, true);
  const schedule = env._tasks.get(taskObjectKey(USER.userId, REPO, threadId)).state.storage.values.get("alarmSchedule");
  assert.ok(Number.isFinite(schedule?.chat), "chat alarm scheduled for the report round");
  const stepped = await advanceChatTurn(env, after);
  assert.equal(stepped.outcome, "done"); assert.deepEqual(seen.rounds, [1, 2], "model called again for the report round");
  assert.ok(seen.reportMessages.some((m) => m.role === "tool" && m.content.includes(SHA)));
  after = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(after.chatTurn.state, "done");
  assert.ok(after.chatTurn.reply.includes(branch), "final reply names branch");
  assert.ok(after.chatTurn.reply.includes(SHA), "final reply carries SHA");
  const { events } = await readEvents(env, after);
  const finished = events.filter((e) => e.type === "chat.turn.finished");
  assert.deepEqual(finished.map((e) => e.data.state), ["awaiting_approval", "done"]);
  assert.equal(finished[1].data.reply, after.chatTurn.reply);
});
test("铁律六 explicit template approve settles done with finished event, zero model calls", async () => {
  const env = makeEnv();
  const seen = { rounds: [], narrationCalls: 0, execRuns: 0 };
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async complete() { seen.narrationCalls += 1; throw new Error("must_not_call"); },
    async completeDetailed() { seen.rounds.push(1); throw new Error("must_not_call"); },
  };
  const trigger = '执行 workspace_exec 写批：在任务分支创建文件 docs/exec-loop-probe-20261227.md，内容一行 "exec loop probe 2026-12-27"，然后 git status';
  const res = await handleChat(chatRequest({ message: trigger, repo: REPO }), env, USER, { provider, listSpecs: async () => SPECS });
  const { threadId } = await res.json();
  await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  const record = await getTaskRecord(env, USER.userId, REPO, threadId);
  const { url, req } = approvalRequest(threadId, { actionId: record.pendingAction.actionId, decision: "approve" });
  const decided = await decideTaskApprovalRaw(threadId, req, url, env, USER, {
    provider, executeWorkspace: execStub(seen), ensureWriteBranch: async () => ({}),
    callTool: async (_e, name, args) => {
      if (name === "blob_upload_start") return { content: [{ type: "text", text: JSON.stringify({ upload_id: "b1" }) }] };
      if (name === "blob_upload_append") return { content: [{ type: "text", text: JSON.stringify({ received_size: args.chunk.length }) }] };
      if (name === "blob_upload_finalize") return { content: [{ type: "text", text: JSON.stringify({ upload_id: args.upload_id, sha: "c".repeat(40), size_bytes: 1 }) }] };
      throw new Error("unexpected " + name);
    },
  });
  assert.equal(decided.status, 202); const ackBody = await decided.json();
  assert.equal(ackBody.chatTurnState, "executing", "ack before execution"); assert.equal(seen.execRuns, 0);
  const stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  const body = { resumed: false, chatTurnState: stepped.task.chatTurn.state, reply: stepped.reply };
  assert.equal(body.chatTurnState, "done"); assert.ok(body.reply.includes(SHA));
  const after = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(after.chatTurn.state, "done");
  assert.deepEqual(seen.rounds, []);
  assert.equal(seen.narrationCalls, 0);
  const { events } = await readEvents(env, after);
  const finished = events.filter((e) => e.type === "chat.turn.finished");
  assert.equal(finished.at(-1).data.state, "done");
  assert.equal(finished.at(-1).data.reply, body.reply, "frontend gets final reply from finished event");
});
test("铁律四/六 delayed text approval resumes from durable state after time passes", async () => {
  const env = makeEnv();
  let round = 0, prState = "open";
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed(messages) {
      round += 1;
      if (round === 1) return { text: "", tool_calls: [{ id: "tc-close", name: "close_pr", arguments: { repo: REPO, pr_number: 95 } }] };
      const tool = messages.find((m) => m.role === "tool");
      return { text: "报告轮：PR #95 已关闭（" + (tool?.content || "") + "）", tool_calls: [] };
    },
  };
  const callTool = async (_e, name) => {
    if (name === "close_pr") { prState = "closed"; return { content: [{ type: "text", text: JSON.stringify({ number: 95, state: prState }) }] }; }
    if (name === "get_pr") return { content: [{ type: "text", text: JSON.stringify({ number: 95, state: prState }) }] };
    throw new Error("unexpected " + name);
  };
  const res = await handleChat(chatRequest({ message: "关掉 PR #95", repo: REPO }), env, USER, { provider, listSpecs: async () => SPECS, callTool });
  const { threadId } = await res.json();
  await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  let record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "awaiting_approval");
  // Simulate approving two days later: age the durable turn, re-read cold.
  const old = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
  record = await updateTaskRecord(env, record, null, { chatTurn: { ...record.chatTurn, startedAt: old, updatedAt: old } });
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  const textRes = await handleRunningTaskMessage(
    { repo: REPO, taskId: threadId, message: "批准", turnId: "00000000-0000-4000-8000-000000000999" },
    env, USER, [], { provider, callTool },
  );
  assert.equal(textRes.status, 202, await textRes.clone().text());
  const textBody = await textRes.json();
  assert.equal(textBody.kind, "queued_task");
  assert.equal(textBody.resumed, true);
  assert.equal(textBody.turnId, record.chatTurn.turnId, "waiter rebinds to the original turn");
  const after = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(after.chatTurn.state, "executing");
  const execStepped = await advanceChatTurn(env, after); assert.equal(execStepped.outcome, "suspended");
  const stepped = await advanceChatTurn(env, execStepped.task);
  assert.equal(stepped.outcome, "done", "aged approval still resumes (budget clock reset)");
  assert.match(stepped.reply, /关闭 PR #95/);
});
test("铁律四 reject resumes report round with rejected tool result, nothing executes", async () => {
  const env = makeEnv();
  const seen = { rounds: [], narrationCalls: 0, execRuns: 0 };
  const { provider, threadId, record } = await popWriteCard(env, seen);
  const { url, req } = approvalRequest(threadId, { actionId: record.pendingAction.actionId, decision: "reject" });
  const decided = await decideTaskApproval(threadId, req, url, env, USER, { provider, executeWorkspace: execStub(seen) });
  const body = await decided.json();
  assert.equal(body.resumed, true);
  assert.equal(seen.execRuns, 0);
  let after = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(after.chatTurn.state, "executing");
  const toolMsg = after.chatTurn.messages.find((m) => m.role === "tool");
  assert.match(toolMsg.content, /approval_rejected/);
  const stepped = await advanceChatTurn(env, after);
  assert.equal(stepped.outcome, "done");
  assert.match(stepped.reply, /approval_rejected|已拒绝/);
  after = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(after.chatTurn.state, "done");
  assert.equal(after.pendingAction, null);
});
test("铁律七 failed turn retries from failed step; completed tool calls never re-run (counted)", async () => {
  const env = makeEnv({ CHAT_TURN_RETRY_BASE_MS: "1", CHAT_TURN_MAX_STEP_RETRIES: "1" });
  let round = 0, toolRuns = 0, mountDown = false;
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() {
      round += 1;
      if (round === 1) return { text: "", tool_calls: [{ id: "tc-pr", name: "get_pr", arguments: { repo: REPO, pr_number: 94 } }] };
      return { text: "PR #94 已关闭，报告补上了。", tool_calls: [] };
    },
  };
  const deps = {
    provider,
    listSpecs: async () => { if (mountDown) throw new Error("mcp_mount_down"); return SPECS; },
    callTool: async () => { toolRuns += 1; return { content: [{ type: "text", text: JSON.stringify({ number: 94, state: "closed" }) }] }; },
  };
  const res = await handleChat(chatRequest({ message: "查一下 PR #94 状态", repo: REPO }), env, USER, deps);
  const { threadId } = await res.json();
  let stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "suspended");
  assert.equal(toolRuns, 1);
  mountDown = true;
  stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "retry_scheduled");
  stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId), { force: true });
  assert.equal(stepped.outcome, "failed");
  let record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "failed");
  assert.equal(record.chatTurn.failedStep.round, 1, "failed step is the report round");
  assert.equal(record.chatTurn.executedCalls.length, 1, "completed call preserved");
  assert.ok(record.chatTurn.messages.some((m) => m.role === "tool"), "loop messages preserved");
  // Retry entry refuses a mismatched turnId, accepts the failed one.
  assert.equal((await retryChatTurn(env, record, { turnId: "nope", deps })).error, "chat_turn_mismatch");
  mountDown = false;
  const retried = await retryChatTurn(env, record, { turnId: record.chatTurn.turnId, deps });
  assert.equal(retried.ok, true);
  stepped = await advanceChatTurn(env, retried.task);
  assert.equal(stepped.outcome, "done");
  assert.match(stepped.reply, /报告补上了/);
  assert.equal(toolRuns, 1, "completed get_pr never re-ran across failure + retry");
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "done");
  assert.equal(record.chatTurn.failedStep, null);
});
test("铁律七 provider-all-down lands failed with classification; retry endpoint resumes same turn", async () => {
  const env = makeEnv();
  let calls = 0, down = true, toolRuns = 0;
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() {
      calls += 1;
      if (down) throw Object.assign(new Error("provider_all_unavailable:groq=429"), { code: "provider_all_unavailable", attemptCount: 3 });
      if (calls === 2) return { text: "", tool_calls: [{ id: "tc-pr2", name: "get_pr", arguments: { repo: REPO, pr_number: 94 } }] };
      return { text: "PR #94 已关闭。", tool_calls: [] };
    },
  };
  const deps = { provider, listSpecs: async () => SPECS, callTool: async () => { toolRuns += 1; return { content: [{ type: "text", text: JSON.stringify({ number: 94, state: "closed" }) }] }; } };
  const res = await handleChat(chatRequest({ message: "查一下 PR #94 状态", repo: REPO, turnId: "00000000-0000-4000-8000-000000000555" }), env, USER, deps);
  const { threadId } = await res.json();
  const stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "failed");
  assert.equal(stepped.retryable, true);
  let record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "failed");
  assert.equal(record.chatTurn.error, "provider_all_unavailable");
  assert.equal(record.chatTurn.attempt, 3, "rotation attempts counted");
  assert.equal(record.chatTurn.failedStep.errorClass, "provider_all_unavailable");
  assert.equal(record.chatTurn.failedStep.round, 0);
  assert.ok(record.messages.some((m) => m.role === "user"), "user message retained for retry");
  const { events } = await readEvents(env, record);
  const finished = events.filter((e) => e.type === "chat.turn.finished").at(-1);
  assert.equal(finished.data.state, "failed");
  assert.equal(finished.data.retryable, true);
  down = false;
  const url = new URL("https://v2.example.com/api/tasks/" + threadId + "/chat-turn/retry?repo=" + encodeURIComponent(REPO));
  const retryRes = await retryTaskChatTurn(threadId, new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ turnId: record.chatTurn.turnId }) }), url, env, USER, deps);
  assert.equal(retryRes.status, 202, await retryRes.clone().text());
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "queued");
  assert.equal(record.chatTurn.turnId, "00000000-0000-4000-8000-000000000555", "same turnId resumes");
  let step = await advanceChatTurn(env, record);
  assert.equal(step.outcome, "suspended");
  step = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(step.outcome, "done");
  assert.equal(toolRuns, 1);
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "done");
  assert.equal(record.chatTurn.failedStep, null);
});
test("铁律五/七 model attempt limit lands failed with limit classification; explicit retry resets budget", async () => {
  const env = makeEnv({ CHAT_TURN_MAX_MODEL_ATTEMPTS: "2" });
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() { throw Object.assign(new Error("provider_rate_limited:groq=429"), { code: "provider_rate_limited", attemptCount: 1 }); },
  };
  const deps = { provider, listSpecs: async () => SPECS, callTool: async () => ({ content: [{ type: "text", text: "{}" }] }) };
  const res = await handleChat(chatRequest({ message: "查一下 PR #94 状态", repo: REPO }), env, USER, deps);
  const { threadId } = await res.json();
  let stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "failed");
  let record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.attempt, 1);
  assert.equal(record.chatTurn.error, "provider_rate_limited");
  const retried = await retryChatTurn(env, record, { deps });
  assert.equal(retried.ok, true);
  assert.equal(retried.chatTurn.attempt, 1, "attempts accumulate across manual retries");
  stepped = await advanceChatTurn(env, retried.task);
  assert.equal(stepped.outcome, "failed");
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.attempt, 2);
  assert.equal(record.chatTurn.error, "model_attempt_limit_exceeded");
  assert.match(record.chatTurn.reply, /已达上限/);
  assert.match(record.chatTurn.reply, /provider_rate_limited/, "underlying classification named");
  const again = await retryChatTurn(env, record, { deps });
  assert.equal(again.ok, true);
  assert.equal(again.chatTurn.attempt, 0, "explicit retry past the limit starts a fresh budget");
});
test("铁律七 runner step failure auto-retries with backoff, then lands failed after the step budget", async () => {
  const env = makeEnv({ CHAT_TURN_RETRY_BASE_MS: "60000" });
  let modelCalls = 0;
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() { modelCalls += 1; return { text: "不该调用", tool_calls: [] }; },
  };
  const deps = { provider, listSpecs: async () => { throw new Error("mcp_mount_down"); }, callTool: async () => ({}) };
  const res = await handleChat(chatRequest({ message: "查一下 PR #94 状态", repo: REPO }), env, USER, deps);
  const { threadId } = await res.json();
  let stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "retry_scheduled");
  let record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "planning");
  assert.equal(record.chatTurn.stepAttempts, 1);
  assert.ok(record.chatTurn.retryAt > Date.now() + 20000, "backoff scheduled (capped at 30s)");
  const waiting = await advanceChatTurn(env, record);
  assert.equal(waiting.outcome, "retry_wait", "backoff window is respected, no silent spin");
  for (let i = 0; i < 2; i += 1) {
    stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId), { force: true });
    assert.equal(stepped.outcome, "retry_scheduled");
  }
  stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId), { force: true });
  assert.equal(stepped.outcome, "failed");
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "failed");
  assert.equal(record.chatTurn.stepAttempts, 3);
  assert.match(record.chatTurn.reply, /自动重试 3 次仍失败/);
  assert.ok(record.chatTurn.failedStep);
  assert.equal(modelCalls, 0);
});
test("铁律七 runner step auto-retry succeeds within budget without re-running completed tools", async () => {
  const env = makeEnv({ CHAT_TURN_RETRY_BASE_MS: "1" });
  let mounts = 0, toolRuns = 0, round = 0;
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() {
      round += 1;
      if (round === 1) return { text: "", tool_calls: [{ id: "tc-pr3", name: "get_pr", arguments: { repo: REPO, pr_number: 94 } }] };
      return { text: "PR #94 已关闭。", tool_calls: [] };
    },
  };
  const deps = {
    provider,
    listSpecs: async () => { mounts += 1; if (mounts === 2) throw new Error("mcp_mount_down"); return SPECS; },
    callTool: async () => { toolRuns += 1; return { content: [{ type: "text", text: JSON.stringify({ number: 94, state: "closed" }) }] }; },
  };
  const res = await handleChat(chatRequest({ message: "查一下 PR #94 状态", repo: REPO }), env, USER, deps);
  const { threadId } = await res.json();
  let stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "suspended");
  assert.equal(toolRuns, 1);
  stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "retry_scheduled", "mount failure on report round auto-retries the step");
  stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId), { force: true });
  assert.equal(stepped.outcome, "done");
  assert.equal(toolRuns, 1, "completed tool call not re-run across step retry");
});

test("铁律四/七 stop linkage: cancelled turn never resumes, card void, stopReport complete", async () => {
  const env = makeEnv();
  const seen = { rounds: [], narrationCalls: 0, execRuns: 0 };
  const { threadId, record } = await popWriteCard(env, seen);
  const url = new URL("https://v2.example.com/api/tasks/" + threadId + "/cancel?repo=" + encodeURIComponent(REPO));
  const cancelled = await cancelTask(threadId, url, env, USER);
  assert.equal(cancelled.status, 200, await cancelled.clone().text());
  const cancelBody = await cancelled.json();
  assert.equal(cancelBody.voidedApprovals, 1);
  assert.ok("runnerRunId" in cancelBody && "runnerCancelled" in cancelBody && "residualProcesses" in cancelBody);
  const after = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(after.status, "CANCELLED");
  assert.equal(after.chatTurn.state, "cancelled");
  assert.equal(after.pendingAction, null);
  assert.deepEqual(Object.keys(after.stopReport).sort(), ["residualProcesses", "runnerCancelled", "runnerRunId", "voidedApprovals"]);
  const schedule = env._tasks.get(taskObjectKey(USER.userId, REPO, threadId)).state.storage.values.get("alarmSchedule");
  assert.ok(!schedule?.chat, "no chat alarm after stop");
  const stepped = await advanceChatTurn(env, after, { force: true });
  assert.equal(stepped.outcome, "cancelled", "stopped turn does not enter the next round");
  assert.deepEqual(seen.rounds, [1], "model not called after stop");
  const { url: aUrl, req } = approvalRequest(threadId, { actionId: record.pendingAction.actionId, decision: "approve" });
  const late = await decideTaskApproval(threadId, req, aUrl, env, USER, { executeWorkspace: execStub(seen) });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error, "approval_void_task_stopped");
  assert.equal(seen.execRuns, 0);
  const retried = await retryChatTurn(env, after, {});
  assert.equal(retried.ok, false);
  assert.equal(retried.error, "task_cancelled");
});

test("铁律六 frontend approval handler waits for finished; summary line before final result", async () => {
  const order = [];
  class FakeEl {
    constructor(tag) { this.tag = tag; this.className = ""; this.dataset = {}; this.children = []; this.textContent = ""; this.disabled = false; this.hidden = false; this.listeners = {}; this.parentElement = null; }
    append(...nodes) { for (const n of nodes) { n.parentElement = this; this.children.push(n); } }
    replaceWith(node) { const p = this.parentElement; const i = p.children.indexOf(this); node.parentElement = p; if (i >= 0) p.children[i] = node; order.push("line"); }
    setAttribute() {}
    addEventListener(type, fn) { this.listeners[type] = fn; }
  }
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: (tag) => new FakeEl(tag) };
  try {
    const conv = new FakeEl("div");
    const card = { actionId: "act-9", status: "pending", commands: ["git status"], branch: "code/task-9", toolName: "workspace_exec" };
    const api = {
      approvalDecision: async () => ({ ok: true, decision: "approve", resumed: true, chatTurnState: "executing", turnId: "turn-9", reply: "中间执行回报", task: { taskId: "t9" } }),
      waitChatTurn: async () => { order.push("waited"); return { state: "done", reply: "最终报告 code/task-9 " + SHA, turnId: "turn-9", task: { taskId: "t9" } }; },
    };
    const el = createApprovalCardElement({ card, onDecision: createApprovalDecisionHandler({
      card, taskId: "t9", targetRepo: REPO, api,
      workSummary: { resumeApproval() {}, settleApproval() {}, track() {}, event() {} },
      isCurrent: () => true, getTurnId: () => "turn-9",
      onResolved: (res) => { order.push("result"); assert.match(res.reply, /最终报告/); },
    }) });
    el.dataset.actionId = "act-9";
    conv.append(el);
    const actions = el.children.find((c) => c.className === "approval-card-actions");
    const approveBtn = actions.children[0];
    await approveBtn.listeners.click();
    assert.deepEqual(order, ["line", "waited", "result"], "line collapses in place, then finished, then result");
    assert.equal(conv.children[0].className, "approval-card-resolved-line");
  } finally { globalThis.document = prevDoc; }
});

test("铁律七 frontend failed-turn retry handler calls the retry entry, never resends prompt", async () => {
  const calls = [], messages = [];
  const handler = createChatTurnRetryHandler({
    api: { retryChatTurn: async (id, repo, opts) => { calls.push({ id, repo, opts }); return { state: "done", reply: "续跑完成", turnId: opts.turnId }; } },
    addMessage: (role, text, meta) => messages.push({ role, text, meta }),
    renderApprovalCard: () => { throw new Error("no card expected"); },
  });
  await handler({ taskId: "t-fail", repo: REPO, turnId: "turn-fail" });
  assert.deepEqual(calls, [{ id: "t-fail", repo: REPO, opts: { turnId: "turn-fail" } }]);
  assert.equal(messages[0].text, "续跑完成");
  assert.equal(messages[0].meta.failedTurn, undefined);
});
