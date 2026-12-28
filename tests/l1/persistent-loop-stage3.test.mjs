// Persistent loop segment 3 (wrap-up): event kinds, task budget, bare errors, stream hardening, self-check leg; names carry invariant numbers.
import test from "node:test"; import assert from "node:assert/strict"; import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path"; import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs"; import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, getTaskRecord, updateTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { EVENT_TYPES, EVENT_KINDS, eventKindFor, sanitizeEvent } from "../../src/workflow/task-events.mjs";
import { buildChatTurn, enqueueChatTurn, advanceChatTurn, chatTurnDecisionPatch, retryChatTurn } from "../../src/orchestrator/chat-loop-runner.mjs";
import { taskBudget, budgetUsage, budgetExceeded, budgetExceededReply } from "../../src/orchestrator/task-budget.mjs";
import { runChatToolLoop } from "../../src/orchestrator/tool-loop.mjs"; import { json } from "../../src/shared/http.mjs";
import { humanErrorMessage } from "../../src/shared/error-copy.mjs"; import { eventKindOf, timelineKindLabel } from "../../frontend/js/summary-format.mjs";
import { createTaskState, reduceTaskEvent } from "../../frontend/js/task-panel.mjs";
import { createTaskStreams, streamBackoffMs, STREAM_MAX_RECONNECTS } from "../../frontend/js/task-stream.mjs";
import { createChatTurnWaiter } from "../../frontend/js/api.mjs"; import { humanErrorText } from "../../frontend/js/i18n.mjs";
import { retryActionFor } from "../../frontend/js/messages.mjs"; const REPO = "org-a/repo-a";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access", email: "owner@example.com" };
const SPECS = [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } }];
function makeStorage() {
  const values = new Map(); return {
    async get(k) { return values.has(k) ? structuredClone(values.get(k)) : undefined; },
    async put(k, v) { values.set(k, structuredClone(v)); },
    async delete(k) { return values.delete(k); },
    async setAlarm() {}, async deleteAlarm() {},
  };
}
function makeEnv(extra = {}) {
  const env = {
    ...githubAppTestBindings([REPO]),
    PROVIDER: "groq", GROQ_KEYS: "k-groq", OPENROUTER_KEYS: "k-or",
    MCP_DISPATCH_TOKEN: "stage3-test-token",
    MY_GITHUB_MCP: { fetch: async (req) => {
      const b = await req.json().catch(() => ({}));
      return Response.json({ jsonrpc: "2.0", id: b.id ?? 1, result: b.method === "tools/list" ? { tools: SPECS } : { ok: true } });
    } },
    ...extra,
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
  return env;
}
const readEvents = async (env, task, after = 0) =>
  (await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task.internal/events?after=" + after)).json();
async function seedTurn(env, turnPatch = {}, recordPatch = {}) {
  const now = new Date().toISOString();
  const taskId = "chat-" + crypto.randomUUID();
  const chatTurn = {
    ...buildChatTurn({ turnId: crypto.randomUUID(), mode: "task", user: USER, message: "查一下 PR #94 状态", explicitMessage: "查一下 PR #94 状态", env }),
    ...turnPatch,
  };
  const record = await createTaskRecord(env, {
    taskId, userId: USER.userId, repo: REPO, ref: "main", threadType: "chat", status: "CHAT", version: 1, instruction: "stage3", messages: [], attachments: [],
    steps: [], diff: [], branch: null, pr: null, error: null,
    createdAt: now, updatedAt: now, chatTurn, lastTurnId: chatTurn.turnId, ...recordPatch,
  });
  return record;
}
test("铁律四 event kinds: server stamps plan/action/result/model/system; legacy inferred read-only", () => {
  assert.deepEqual(EVENT_KINDS, ["plan", "action", "result", "model", "system"]); assert.equal(eventKindFor("assistant.delta"), "model");
  assert.equal(eventKindFor("turn.stage", { stage: "model_generating" }), "plan"); assert.equal(eventKindFor("turn.stage", { stage: "awaiting_approval" }), "system");
  assert.equal(eventKindFor("tool.call.started"), "action"); assert.equal(eventKindFor("exec.started"), "action");
  assert.equal(eventKindFor("tool.approval.requested"), "action"); assert.equal(eventKindFor("tool.call.finished"), "result");
  assert.equal(eventKindFor("exec.finished"), "result");
  assert.equal(eventKindFor("tool.approval.resolved"), "result");
  assert.equal(eventKindFor("chat.turn.finished"), "system");
  assert.equal(eventKindFor("tool.mounted"), "system");
  // sanitizeEvent is the single stamping point; a forged kind is ignored.
  assert.equal(sanitizeEvent({ type: "assistant.delta", kind: "system", data: { text: "x" } }).kind, "model");
  assert.equal(sanitizeEvent({ type: "tool.call.finished", data: {} }).kind, "result");
  // Frontend table aligns with the server for every stored type, and legacy events without kind infer the same kind from type.
  for (const type of EVENT_TYPES) {
    for (const data of [{}, { stage: "model_generating" }, { stage: "validating" }]) {
      assert.equal(eventKindOf({ type, data }), eventKindFor(type, data), type + " " + JSON.stringify(data));
      assert.equal(eventKindOf({ type, kind: eventKindFor(type, data), data }), eventKindFor(type, data));
    }
  }
  assert.deepEqual(["plan", "action", "result", "model", "system"].map(timelineKindLabel), ["计划", "动作", "结果", "模型", "系统"]);
});
test("铁律四 summary timeline rows carry event kind aligned with Thought/Ran/Called/Read/Searched", () => {
  const state = createTaskState({ taskId: "t1", repo: REPO, turnId: "turn-1" });
  const at = new Date().toISOString();
  reduceTaskEvent(state, { seq: 1, type: "turn.stage", kind: "plan", at, data: { stage: "model_generating", label: "模型生成中" } });
  assert.equal(state.steps.length, 0, "plan stage mints no 0ms Thought row");
  assert.equal(state.stage, "模型生成中", "plan stage stays summary-line suffix state");
  reduceTaskEvent(state, { seq: 2, type: "tool.call.started", kind: "action", at, data: { toolCallId: "c1", tool: "get_pr", args: "{}" } });
  assert.equal(state.steps[0].eventKind, "action");
  reduceTaskEvent(state, { seq: 3, type: "tool.call.finished", kind: "result", at, data: { toolCallId: "c1", tool: "get_pr", ok: true, result: "ok" } });
  assert.equal(state.steps[0].eventKind, "result", "settled row reads as result");
  // Legacy event without kind infers action from type.
  const legacy = createTaskState({ taskId: "t2", repo: REPO, turnId: "turn-2" });
  reduceTaskEvent(legacy, { seq: 1, type: "exec.started", at, data: { toolCallId: "c2", commands: ["git status"] } });
  assert.equal(legacy.steps[0].eventKind, "action");
  assert.equal(legacy.steps[0].kind, "command", "Ran classification unchanged");
});
test("铁律七 task budget defaults, env config, stored fallback, usage accounting", () => {
  assert.deepEqual(taskBudget({}), { maxRounds: 12, maxDurationMs: 900000, maxToolCalls: 40 });
  assert.deepEqual(
    taskBudget({ CHAT_TURN_MAX_ROUNDS: "3", CHAT_TURN_MAX_DURATION_MS: "60000", CHAT_TURN_MAX_TOOL_CALLS: "5" }), { maxRounds: 3, maxDurationMs: 60000, maxToolCalls: 5 });
  assert.equal(taskBudget({ CHAT_TURN_MAX_ROUNDS: "abc" }, { maxRounds: 7 }).maxRounds, 7, "stored wins over invalid env");
  assert.equal(taskBudget({}, { maxRounds: -1 }).maxRounds, 12, "invalid stored falls to default");
  const usage = budgetUsage({
    round: 5, budgetBaseRound: 2,
    executedCalls: [{}, {}, { deduplicated: true }, {}], budgetBaseToolCalls: 1,
    budgetActiveMs: 1000, budgetSegmentStartedAt: null, steps: [{}, {}],
  });
  assert.deepEqual(usage, { rounds: 3, toolCalls: 2, activeMs: 1000, completedSteps: 2 });
  assert.equal(budgetExceeded({ round: 1, executedCalls: [], budgetActiveMs: 0, budgetSegmentStartedAt: null, steps: [] }, taskBudget({})), null);
});
test("铁律七 budget rounds exceeded lands failed with item, completed steps, retry entry", async () => {
  const env = makeEnv({ CHAT_TURN_MAX_ROUNDS: "2" });
  let modelCalls = 0;
  const provider = { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" }, async completeDetailed() { modelCalls += 1; return { text: "不该被调用", tool_calls: [] }; } };
  const record = await seedTurn(env, {
    round: 2, steps: [{ round: 0, state: "tool_call" }, { round: 1, state: "tool_call" }],
    messages: [{ role: "system", content: "s" }, { role: "user", content: "查一下 PR #94 状态" }],
    executedCalls: [{ toolCallId: "c1", tool: "get_pr", ok: true }],
  });
  const stepped = await advanceChatTurn(env, record, { provider, listSpecs: async () => SPECS });
  assert.equal(stepped.outcome, "failed");
  assert.equal(modelCalls, 0, "budget check runs before any model call");
  assert.match(stepped.reply, /任务级预算超限/);
  assert.match(stepped.reply, /模型轮次已达上限（已用 2 轮，上限 2 轮）/);
  assert.match(stepped.reply, /已完成 2 步/);
  assert.match(stepped.reply, /从失败步重试/);
  const after = await getTaskRecord(env, USER.userId, REPO, record.taskId);
  assert.equal(after.chatTurn.state, "failed");
  assert.equal(after.chatTurn.error, "task_budget_exceeded");
  assert.equal(after.chatTurn.failedStep.errorClass, "task_budget_exceeded");
  assert.equal(stepped.retryable, true);
  const { events } = await readEvents(env, after);
  const finished = events.filter((e) => e.type === "chat.turn.finished").at(-1);
  assert.equal(finished.kind, "system");
  assert.equal(finished.data.budgetLimit, "maxRounds");
  assert.equal(finished.data.completedSteps, 2);
  assert.equal(finished.data.retryable, true);
  // Manual retry opens a fresh budget window from the failed step.
  const retried = await retryChatTurn(env, after, { turnId: after.chatTurn.turnId });
  assert.equal(retried.ok, true);
  assert.equal(retried.chatTurn.budgetBaseRound, 2);
  assert.equal(retried.chatTurn.budgetActiveMs, 0);
  assert.equal(budgetExceeded(retried.chatTurn, taskBudget(env, retried.chatTurn.budget)), null);
});
test("铁律七 budget duration exceeded lands failed; single-round 55s cap is gone", async () => {
  const env = makeEnv({ CHAT_TURN_MAX_DURATION_MS: "5000" });
  const record = await seedTurn(env, {
    round: 1, steps: [{ round: 0, state: "tool_call" }],
    budgetActiveMs: 9000, budgetSegmentStartedAt: null,
    messages: [{ role: "system", content: "s" }, { role: "user", content: "查一下 PR #94 状态" }],
  });
  const stepped = await advanceChatTurn(env, record, {
    provider: { provider: "stub", model: "s1", async completeDetailed() { return { text: "x", tool_calls: [] }; } }, listSpecs: async () => SPECS, });
  assert.equal(stepped.outcome, "failed");
  assert.match(stepped.reply, /任务运行时长已达上限（已运行 9 秒，上限 5 秒；等待批准的时间不计入）/);
  assert.match(stepped.reply, /已完成 1 步/);
  // A turn whose wall clock started 2 minutes ago but whose active budget is fresh runs fine: no 55s single-round interception, model single-call timeout stays 30s.
  const env2 = makeEnv();
  const task = await seedTurn(env2, {});
  let seenTimeout = null;
  const provider = { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed(_msgs, opts = {}) { seenTimeout = opts.timeoutMs; return { text: "查完了。", tool_calls: [] }; } };
  const result = await runChatToolLoop({
    env: env2, user: USER, repo: REPO, chatTask: task, canonicalThread: task, provider, message: "查一下 PR #94 状态", explicitMessage: "查一下 PR #94 状态",
    persist: async () => task, listSpecs: async () => SPECS,
    turnId: task.chatTurn.turnId, maxRoundsThisStep: 1,
    resume: { turnStartedMs: Date.now() - 120000 },
  });
  assert.equal(result.outcome, "done");
  assert.equal(seenTimeout, 30000, "model single-call timeout retained");
});
test("铁律七 budget tool-calls exceeded lands failed before more calls", async () => {
  const env = makeEnv({ CHAT_TURN_MAX_TOOL_CALLS: "3" });
  const record = await seedTurn(env, {
    round: 1, steps: [{ round: 0, state: "tool_call" }],
    executedCalls: [
      { toolCallId: "c1", tool: "get_pr", ok: true },
      { toolCallId: "c2", tool: "get_pr", ok: true },
      { toolCallId: "c3", tool: "get_pr", ok: true },
      { toolCallId: "c3d", tool: "get_pr", ok: true, deduplicated: true },
    ],
    messages: [{ role: "system", content: "s" }, { role: "user", content: "查一下 PR #94 状态" }],
  });
  const stepped = await advanceChatTurn(env, record, {
    provider: { provider: "stub", model: "s1", async completeDetailed() { return { text: "x", tool_calls: [] }; } }, listSpecs: async () => SPECS, });
  assert.equal(stepped.outcome, "failed");
  assert.match(stepped.reply, /工具调用次数已达上限（已调用 3 次，上限 3 次）/);
  const after = await getTaskRecord(env, USER.userId, REPO, record.taskId);
  assert.equal(after.chatTurn.state, "failed");
  assert.equal(after.chatTurn.failedStep.errorClass, "task_budget_exceeded");
});
test("铁律七 awaiting_approval wait never counts toward duration budget", async () => {
  const env = makeEnv({ CHAT_TURN_MAX_DURATION_MS: "60000" });
  const hourAgo = new Date(Date.now() - 3600000).toISOString();
  const record = await seedTurn(env, {
    state: "awaiting_approval", round: 1,
    steps: [{ round: 0, state: "awaiting_approval" }],
    budgetActiveMs: 2000, budgetSegmentStartedAt: null, awaitingSince: hourAgo,
    startedAt: hourAgo, updatedAt: hourAgo,
    messages: [
      { role: "system", content: "s" },
      { role: "user", content: "在任务分支创建文件 docs/x.md 然后 git status" },
      { role: "assistant", content: "", tool_calls: [{ id: "tc-1", name: "workspace_exec", arguments: { commands: ["git status"] } }] },
    ],
    executedCalls: [{ toolCallId: "tc-1", tool: "workspace_exec", ok: false, awaitingApproval: true }],
  }, { pendingAction: { actionId: "a1", status: "pending", knownParams: { toolCallIds: ["tc-1"], branch: "code/task-abc" } } });
  // Usage while parked: only the folded 2s counts, not the hour wait.
  assert.equal(budgetUsage(record.chatTurn).activeMs, 2000);
  assert.equal(budgetExceeded(record.chatTurn, taskBudget(env)), null);
  // Approval decision resumes: segment opens now, wait excluded.
  const patch = chatTurnDecisionPatch(record, {
    decision: "approved", reply: "已执行", ok: true, toolCallIds: ["tc-1"],
    branch: "code/task-abc", afterSha: "b".repeat(40), changedPaths: ["docs/x.md"],
  });
  assert.equal(patch.chatTurn.state, "executing");
  assert.ok(patch.chatTurn.budgetSegmentStartedAt > Date.now() - 5000, "segment restarts at decision");
  assert.equal(patch.chatTurn.budgetActiveMs, 2000);
  const saved = await updateTaskRecord(env, record, null, { pendingAction: null, ...patch });
  const provider = { provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" }, async completeDetailed() { return { text: "文件已创建，分支 code/task-abc。", tool_calls: [] }; } };
  const stepped = await advanceChatTurn(env, saved, { provider, listSpecs: async () => SPECS });
  assert.equal(stepped.outcome, "done", "late approval is not budget-killed: " + stepped.reply);
});
class FakeEventSource {
  static instances = [];
  constructor(url) { this.url = url; this.listeners = {}; this.closed = false; FakeEventSource.instances.push(this); }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  emit(name, data) { for (const fn of this.listeners[name] || []) fn({ data: JSON.stringify(data) }); }
  close() { this.closed = true; }
}
function fakeScheduler() {
  const timers = [];
  return {
    timers,
    setTimeoutImpl: (fn, ms) => { const t = { fn, ms, unref() {} }; timers.push(t); return t; }, clearTimeoutImpl: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    runNext() { const t = timers.shift(); if (t) t.fn(); return t; }, };
}
test("铁律四/七 task stream: seq gap re-pulls afterSeq, terminal end never reconnects", () => {
  FakeEventSource.instances = [];
  const sched = fakeScheduler();
  const seen = [], warnings = [];
  let ends = 0;
  const streams = createTaskStreams({
    urlFor: (id, repo, after) => "/events/" + id + "?after=" + after,
    onEvent: (_id, event) => seen.push(event.seq),
    onEnd: () => { ends += 1; },
    onWarning: (_id, msg) => warnings.push(msg),
    EventSourceImpl: FakeEventSource,
    setTimeoutImpl: sched.setTimeoutImpl, clearTimeoutImpl: sched.clearTimeoutImpl,
  });
  assert.equal(streams.open("t1", REPO), true);
  const first = FakeEventSource.instances[0];
  first.emit("task", { seq: 1, type: "tool.call.started" });
  first.emit("task", { seq: 3, type: "tool.call.finished" });
  assert.deepEqual(seen, [1], "out-of-order event held until gap replay");
  assert.equal(FakeEventSource.instances.length, 2, "gap triggers immediate re-pull");
  assert.match(FakeEventSource.instances[1].url, /after=1$/);
  assert.ok(warnings.some((w) => /缺口/.test(w)));
  const second = FakeEventSource.instances[1];
  second.emit("task", { seq: 2, type: "output" });
  second.emit("task", { seq: 3, type: "tool.call.finished" });
  assert.deepEqual(seen, [1, 2, 3]);
  second.emit("end", {});
  assert.equal(ends, 1);
  assert.equal(streams.has("t1"), false);
  second.onerror?.();
  assert.equal(sched.timers.length, 0, "no reconnect scheduled after terminal end");
  assert.equal(FakeEventSource.instances.length, 2);
});
test("铁律七 task stream: reconnect backoff with cap and human warning", () => {
  FakeEventSource.instances = [];
  const sched = fakeScheduler();
  const warnings = [];
  let ends = 0;
  const streams = createTaskStreams({
    urlFor: (id, repo, after) => "/events/" + id + "?after=" + after,
    onEvent: () => {}, onEnd: () => { ends += 1; },
    onWarning: (_id, msg) => warnings.push(msg),
    EventSourceImpl: FakeEventSource, maxReconnects: 3,
    setTimeoutImpl: sched.setTimeoutImpl, clearTimeoutImpl: sched.clearTimeoutImpl,
  });
  assert.equal(streamBackoffMs(1), 1000); assert.equal(streamBackoffMs(2), 2000);
  assert.equal(streamBackoffMs(99), 15000); assert.equal(STREAM_MAX_RECONNECTS, 8);
  streams.open("t1", REPO);
  for (let i = 0; i < 3; i += 1) {
    FakeEventSource.instances.at(-1).onerror();
    const timer = sched.runNext();
    assert.equal(timer.ms, 1000 * 2 ** i, "exponential backoff");
  }
  assert.equal(FakeEventSource.instances.length, 4);
  FakeEventSource.instances.at(-1).onerror();
  assert.equal(sched.timers.length, 0, "cap reached: no more reconnects");
  assert.equal(ends, 1);
  assert.ok(warnings.some((w) => /多次中断，已停止自动重连/.test(w)));
  assert.ok(warnings.every((w) => /[\u3400-\u9fff]/.test(w)), "warnings are human copy");
});
test("铁律四/七 chat waiter: gap re-pull, end-before-settle reconnects, reconnect cap keeps polling", async () => {
  FakeEventSource.instances = [];
  const sched = fakeScheduler();
  const seen = [], warnings = [];
  const waiter = createChatTurnWaiter({
    repo: REPO, threadId: "chat-1", turnId: "turn-1", afterSeq: 5,
    onStreamEvent: (event) => seen.push(event.seq),
    onStreamWarning: (msg) => warnings.push(msg),
    pollMs: 5, fetchTask: async () => null,
    EventSourceImpl: FakeEventSource, maxReconnects: 2,
    setTimeoutImpl: sched.setTimeoutImpl, clearTimeoutImpl: sched.clearTimeoutImpl,
  });
  waiter.open();
  const first = FakeEventSource.instances[0];
  assert.match(first.url, /after=5/);
  first.emit("task", { seq: 7, type: "tool.call.finished", data: {} });
  assert.deepEqual(seen, [], "gap event held for replay");
  assert.equal(FakeEventSource.instances.length, 2);
  assert.match(FakeEventSource.instances[1].url, /after=5/);
  const second = FakeEventSource.instances[1];
  second.emit("task", { seq: 6, type: "output", data: {} });
  second.emit("task", { seq: 7, type: "tool.call.finished", data: {} });
  assert.deepEqual(seen, [6, 7]);
  second.emit("end", {}); // 12:25: end before settle must reconnect
  assert.equal(sched.timers.length, 1, "end before settle schedules reconnect");
  sched.runNext();
  assert.equal(FakeEventSource.instances.length, 3);
  waiter.close();
  FakeEventSource.instances = []; // reconnect cap below
  const waiter2 = createChatTurnWaiter({
    repo: REPO, threadId: "chat-2", turnId: "turn-2",
    onStreamWarning: (msg) => warnings.push(msg),
    pollMs: 5, fetchTask: async () => null,
    EventSourceImpl: FakeEventSource, maxReconnects: 2,
    setTimeoutImpl: sched.setTimeoutImpl, clearTimeoutImpl: sched.clearTimeoutImpl,
  });
  waiter2.open();
  for (let i = 0; i < 2; i += 1) { FakeEventSource.instances.at(-1).onerror(); sched.runNext(); }
  FakeEventSource.instances.at(-1).onerror();
  assert.equal(sched.timers.length, 0);
  assert.ok(warnings.some((w) => /轮询任务状态/.test(w)));
  waiter2.close();
});
test("铁律四/七 bare errors: json() injects human message, preserves caller copy", async () => {
  const bare = await json({ error: "task_not_found" }, 404).json();
  assert.equal(bare.error, "task_not_found");
  assert.match(bare.message, /找不到这条任务记录/);
  const unknown = await json({ error: "some_new_thing_failed" }, 502).json();
  assert.match(unknown.message, /服务暂时无法完成请求/);
  assert.doesNotMatch(unknown.message, /some_new_thing/);
  const dynamic = await json({ error: "repository_not_allowlisted" }, 403).json();
  assert.match(dynamic.message, /GitHub App/);
  const kept = await json({ error: "policy_denied", message: "自定义人话。" }, 403).json();
  assert.equal(kept.message, "自定义人话。");
  const replyKept = await json({ error: "x_failed", reply: "人话回复。" }, 500).json();
  assert.equal(replyKept.message, undefined);
  const selfCheck = await json({ ok: false, code: "no_healthy_model", segments: [] }, 502).json();
  assert.equal(selfCheck.message, undefined, "internal code contract keeps exact shape");
  const okBody = await json({ ok: true, kind: "chat" }).json();
  assert.equal(okBody.message, undefined, "success bodies untouched");
  for (const code of ["unauthorized", "repo_required", "chat_turn_not_failed", "task_budget_exceeded", "weird_code"]) {
    assert.match(humanErrorMessage(code, 400), /[\u3400-\u9fff]/, code);
  }
  // Frontend guard: machine codes never render, human copy passes.
  assert.equal(humanErrorText("task_not_found", "兜底人话。"), "兜底人话。");
  assert.equal(humanErrorText("Load failed", "兜底人话。"), "兜底人话。");
  assert.equal(humanErrorText("任务失败：权限不足。", "兜底。"), "任务失败：权限不足。");
  assert.equal(humanErrorText("", ""), "");
});
async function listMjs(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await listMjs(path));
    else if (entry.name.endsWith(".mjs")) out.push(path);
  }
  return out;
}
test("铁律四/七 bare-error inventory scan: user exits covered, internal exits listed", async () => {
  const inventory = await readFile("docs/bare-error-inventory.md", "utf8");
  const srcFiles = await listMjs("src");
  let jsonSites = 0;
  for (const file of srcFiles) {
    const text = await readFile(file, "utf8");
    // No module may define its own json() bypassing the injector.
    if (file !== "src/shared/http.mjs") {
      assert.doesNotMatch(text, /function json\(/, file + " must use shared http json()");
    }
    jsonSites += [...text.matchAll(/(?<!Response\.)\bjson\(\{[^}]*?\berror\s*:\s*"/g)].length;
    const responseSites = [...text.matchAll(/Response\.json\(\{[^}]*?\berror\s*:\s*"/g)].length;
    if (responseSites > 0) {
      assert.ok(inventory.includes(file), file + " Response.json error exits must be in the inventory");
    }
  }
  assert.ok(jsonSites >= 150, "scan actually covers the bare-code surface: " + jsonSites);
  assert.match(inventory, /171 处/);
  // Frontend: no direct rendering of machine error fields. settings-sheet is a frozen file; its res?.error fallback is
  // unreachable because api request() injects message whenever a body carries error (asserted below), so message always wins.
  const apiText = await readFile("frontend/js/api.mjs", "utf8");
  assert.match(apiText, /data = \{ \.\.\.data, message: fallbackErrorMessage/);
  for (const file of await listMjs("frontend/js")) {
    const text = await readFile(file, "utf8");
    if (!file.endsWith("settings-sheet.mjs")) assert.doesNotMatch(text, /\bres\?\.error\b|\bresult\.error \|\|/, file);
    if (!file.endsWith("fixture.mjs")) {
      assert.doesNotMatch(text, /throw new Error\("[a-z][a-z0-9_]+"\)/, file + " bare throw");
    }
  }
});
test("铁律七 no fake retries: failed turn only via server entry, prompt only via real resend", async () => {
  const failedTurn = { taskId: "t1", repo: REPO, turnId: "turn-1" };
  assert.deepEqual(
    retryActionFor({ role: "assistant", meta: { failedTurn, retryText: "原消息" }, hasTurnHandler: true, hasPromptHandler: true }), { kind: "turn", failedTurn }, "failed turn never resends prompt text");
  assert.deepEqual(
    retryActionFor({ role: "assistant", meta: { failedTurn, retryText: "原消息" }, hasTurnHandler: false, hasPromptHandler: true }),
    { kind: "none" }, "no server entry handler means no button, not a fake resend");
  assert.deepEqual(
    retryActionFor({ role: "assistant", meta: { retryText: "原消息" }, hasPromptHandler: true }), { kind: "prompt", promptText: "原消息" });
  assert.deepEqual(
    retryActionFor({ role: "assistant", meta: {}, fallbackPrompt: "", hasPromptHandler: true }), { kind: "none" });
  assert.deepEqual(
    retryActionFor({ role: "user", raw: "你好", hasPromptHandler: false }), { kind: "none" });
  const apiText = await readFile("frontend/js/api.mjs", "utf8");
  assert.match(apiText, /\/chat-turn\/retry/, "retry posts the real server entry");
  const messagesText = await readFile("frontend/js/messages.mjs", "utf8");
  assert.match(messagesText, /retryAction\.kind === "none" \? \[\]/, "button omitted without a real entry");
});
test("铁律六 self-check persistent loop leg: enqueue-step-card-approve-persist with labelled legs", async () => {
  const { createHmac, randomUUID } = await import("node:crypto");
  const { handleWriteLoopSelfCheck, SELF_CHECK_PATH } = await import("../../src/orchestrator/self-check.mjs");
  const token = "stage3-self-check-token";
  const repo = "tianxin1300/openmanus-v2";
  const env = makeEnv({ MCP_DISPATCH_TOKEN: token, AUTH_ALLOWED_REPOS: repo });
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    iss: "my-github-mcp", aud: "self-check", scope: "write_loop.selfcheck",
    method: "POST", path: SELF_CHECK_PATH, iat: now, exp: now + 60, nonce: randomUUID(),
  })).toString("base64url");
  const request = new Request("https://app.internal" + SELF_CHECK_PATH, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token, "X-Openmanus-Context": payload,
      "X-Openmanus-Signature": createHmac("sha256", token).update(payload).digest("base64url"),
      "Content-Type": "application/json",
    },
    body: "{}", });
  const mcpResult = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
  const response = await handleWriteLoopSelfCheck(request, env, {
    executeImpl: async (input) => {
      for (const name of ["blob_upload_start", "blob_upload_append", "blob_upload_finalize"]) {
        await input.callTool(env, name, { repo }, { task: input.task, repo });
      }
      return { status: 200, reply: "已经写好了。\n\n- 文件：`" + input.fileWrites[0].path + "`\n- 位置：任务分支 `" + input.branch + "`，还没有合进主分支\n- 检查：我重新打开确认过，文件在，内容也对得上。\n- 提交编号：`" + "b".repeat(40) + "`", patchBlobSha: "a".repeat(40),
        execution: { ok: true, branch: input.branch, after_sha: "b".repeat(40), run_id: 7, run_url: "https://example.invalid/run/7", changed_paths: [input.fileWrites[0].path], verified: true, verification: "重新打开确认过，文件在，内容也对得上。" } };
    },
    callTool: (() => { const st = { created: false, patched: false, finalized: 0 }; return async (_e, name, args = {}) => {
      if (name === "get_file" && String(args.path || "").includes("self-check-chain")) { const suf = String(args.path).match(/self-check-chain-([0-9a-f]+)\.md/)?.[1] || ""; return { content: [{ type: "text", text: (st.patched ? "chain-done " : "chain ") + suf + "\n" }] }; }
      if (name === "get_file") { if (!st.finalized || String(args.path).includes("reject")) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: "file_not_found" }) }] }; return { content: [{ type: "text", text: JSON.stringify({ path: args.path, content: "write-loop self-check " + String(args.path).match(/self-check-([0-9a-f]+)\.md/)?.[1] + "\n" }) }] }; }
      if (name === "get_branch" && args.branch !== "main" && !st.created) throw new Error("github_api_http_404:Branch not found");
      if (name === "get_branch") return mcpResult({ name: args.branch, commit: { sha: st.patched ? "b".repeat(40) : "a".repeat(40) } });
      if (name === "create_branch") { st.created = true; return mcpResult({ branch: args.branch, head_sha: "a".repeat(40) }); }
      if (name === "create_file") return mcpResult({ commit: { sha: "c".repeat(40) } });
      if (name === "batch_patch") { st.patched = true; return mcpResult({ commit_sha: "b".repeat(40) }); }
      if (name === "delete_branch") return mcpResult({ deleted: true, verified_absent: true });
      if (name === "blob_upload_finalize") st.finalized += 1;
      return mcpResult({ upload_id: "blob-upload-x", sha: "a".repeat(40) }); }; })(),
    executeWorkspaceImpl: async () => ({ ok: true, status: "completed", logs: ["done"], after_sha: "b".repeat(40) }), probeImpl: async (name) => name === "get_branch"
      ? { commit: { sha: "b".repeat(40) } }
      : { deleted: true, verified_absent: true },
    createTaskImpl: async () => ({}),
    updateTaskImpl: async () => ({}),
    probeSummaryImpl: async () => ({ ok: true, healthyCount: 1, taskEligible: ["stub/model"], priority: [], results: [] }),
    longTaskImpl: async () => ({ ok: true, legs: { enqueue: "real", step: "real", model: "real", tools: "real", http_entry: "equivalence_service_user" }, enqueuedState: "queued", finalState: "done", toolCalls: ["list_directory"] }), externalHandshakeImpl: async () => ({ ok: true, protocolVersion: "2025-03-26", pingStatus: 200, noteStatus: 202, toolCount: 79 }), realModelImpl: async ({ delayPath }) => ({ kind: "clarify", approvalCard: { status: "pending" }, pendingAction: { knownParams: { branch: "code/task-selfcheck", commands: ["git status"], fileWrites: [{ path: delayPath, content: "delay" }] } }, modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" } }), oldConversationImpl: async ({ branch, modelPath }) => ({
      kind: "clarify", approvalCard: { status: "pending" },
      pendingAction: { knownParams: { branch, commands: ["git status"], fileWrites: [{ path: modelPath, content: "model-path" }] } },
      modelUsed: { provider: "groq", model: "openai/gpt-oss-120b" },
    }),
    providerImpl: { completeDetailed: async () => {
      const e = new Error("provider_all_unavailable"); e.code = "provider_all_unavailable"; throw e;
    } },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  const loop = body.segments.find((s) => s.segment === "persistent_loop_enqueue_step_card_approve_persist");
  assert.ok(loop, "persistent loop segment present");
  assert.equal(loop.ok, true, JSON.stringify(loop));
  assert.equal(loop.enqueuedState, "queued");
  assert.equal(loop.stepOutcome, "awaiting_approval");
  assert.equal(loop.finalState, "done");
  assert.equal(loop.eventKinds["assistant.delta"], "model");
  assert.equal(loop.eventKinds["tool.approval.requested"], "action");
  assert.equal(loop.eventKinds["chat.turn.finished"], "system");
  assert.deepEqual(loop.legs, {
    enqueue: "real", step: "real", card: "real", approval: "equivalence_same_queue_patch_service_user_cannot_pass_human_github_auth", execution: "real_alarm_lane_same_execute_confirmed_command", persist: "real_record_and_event_log",
  }, "real vs equivalence legs labelled, no mock dressed as real");
  assert.equal(loop.ackBeforeExecution, true); assert.equal(loop.eventOrderOk, true); assert.equal(loop.liveReplayIdentical, true);
  assert.ok(loop.samples.successReport && loop.samples.approvalCardSummary && loop.samples.summaryLine);
  assert.ok(body.segments.some((s) => s.segment === "old_conversation_model_write_batch" && s.ok), "old-conversation model path segment retained");
  assert.ok(body.segments.every((s) => s.ok));
});
