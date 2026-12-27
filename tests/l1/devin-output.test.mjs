import test from "node:test";
import assert from "node:assert/strict";
import { createDeltaQueue } from "../../src/orchestrator/delta-queue.mjs";
import { explicitNarration, isSlimReportRound, buildReportMessages } from "../../src/orchestrator/tool-loop-report.mjs";
import { slimToolSchema, toOpenAIToolDefs } from "../../src/providers/tools-support.mjs";
import { ResilientProvider, clearProviderNegativeCache } from "../../src/providers/router.mjs";
import { ProviderHttpError } from "../../src/providers/keys.mjs";
import { getProvider } from "../../src/providers/index.mjs";
import { createAssistantStream } from "../../frontend/js/assistant-stream.mjs";
import { createTaskState, reduceTaskEvent, createWorkSummary, formatWorkSummaryText, formatActionLabel, classifyActionKind, applyTaskSummary } from "../../frontend/js/task-panel.mjs";
import { createSendQueue } from "../../frontend/js/send-queue.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { handleChatTurn } from "../../src/orchestrator/chat-turn.mjs";

test("delta queue coalesces, keeps per-round offsets, flushes at 160 chars and on demand in order", async () => {
  const batches = [];
  const queue = createDeltaQueue({ emit: async (events) => { batches.push(events); }, turnId: "t1", flushMs: 10000 });
  queue.push("好，我", 0);
  queue.push("查一下。", 0);
  queue.push("当前在 main。", 1);
  assert.equal(batches.length, 0, "push never waits on persistence");
  await queue.flush();
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].map((e) => [e.data.round, e.data.offset, e.data.text]), [
    [0, 0, "好，我查一下。"],
    [1, 0, "当前在 main。"],
  ]);
  queue.push("x".repeat(160), 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(batches.length, 2, "160 chars flush immediately");
  assert.equal(batches[1][0].data.offset, 9);
  await queue.narrate("尾巴", 1);
  assert.equal(batches.at(-1)[0].data.text, "尾巴");
});

test("explicit narration is human and command-aware", () => {
  assert.equal(explicitNarration(["git branch"]), "好，我查一下当前分支。");
  assert.equal(explicitNarration(["git status"]), "好，我看一下工作区状态。");
  assert.equal(explicitNarration(["npm test"]), "好，我来执行 `npm test`。");
  assert.match(explicitNarration(["git status", "git diff"]), /2 条命令/);
});

test("slim report round only after explicit-command completed batches", () => {
  const read = [{ access: "read", ok: true }];
  // Non-explicit read-only batches keep tools mounted: multi-step read-only
  // investigation must not be truncated into a summary-only round.
  assert.equal(isSlimReportRound({ executedCalls: read, lastRoundCompleted: true }), false);
  assert.equal(isSlimReportRound({ executedCalls: [{ access: "read", readOnly: true, ok: true }], lastRoundCompleted: true }), false);
  assert.equal(isSlimReportRound({ explicitExec: { commands: ["rm x"] }, executedCalls: [{ access: "workspace_exec" }], lastRoundCompleted: true }), true);
  assert.equal(isSlimReportRound({ explicitExec: { commands: ["git branch"] }, executedCalls: read, lastRoundCompleted: true }), true);
  assert.equal(isSlimReportRound({ executedCalls: [{ access: "write_gated", awaitingApproval: true }], lastRoundCompleted: true }), false);
  assert.equal(isSlimReportRound({ explicitExec: { commands: ["rm x"] }, executedCalls: [{ access: "write_gated", awaitingApproval: true }], lastRoundCompleted: true }), false);
  assert.equal(isSlimReportRound({ executedCalls: [{ access: "unknown" }], lastRoundCompleted: true }), false);
  assert.equal(isSlimReportRound({ executedCalls: read, lastRoundCompleted: false }), false);
  assert.equal(isSlimReportRound({ explicitExec: { commands: ["git branch"] }, executedCalls: read, lastRoundCompleted: false }), false);
  assert.equal(isSlimReportRound({ executedCalls: [], lastRoundCompleted: true }), false);
  assert.equal(isSlimReportRound({ explicitExec: { commands: ["git branch"] }, executedCalls: [], lastRoundCompleted: true }), false);
  const messages = buildReportMessages([
    { role: "system", content: "sys" },
    { role: "user", content: "old" },
    { role: "assistant", content: "old answer" },
    { role: "user", content: "git branch" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "workspace_exec", arguments: {} }] },
    { role: "tool", tool_call_id: "c1", name: "workspace_exec", content: "y".repeat(9000) },
  ]);
  assert.deepEqual(messages.map((m) => m.role), ["system", "user", "assistant", "tool"]);
  assert.equal(messages[1].content, "git branch");
  assert.ok(messages[3].content.length < 6100, "tool payload capped");
});

test("tool schema slimming strips constraints, caps descriptions, never mutates the spec", () => {
  const spec = {
    name: "demo",
    description: "d".repeat(300),
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        path: { type: "string", pattern: "^a", minLength: 1, maxLength: 9, description: "p".repeat(300) },
        n: { type: "number", minimum: 0, maximum: 5 },
        mode: { type: "string", enum: ["fast", "full"] },
      },
      required: ["path"],
    },
  };
  const [def] = toOpenAIToolDefs([spec]);
  assert.equal(def.function.description.length, 160);
  assert.equal(def.function.parameters.additionalProperties, undefined);
  assert.deepEqual(Object.keys(def.function.parameters.properties.path).sort(), ["description", "type"]);
  assert.equal(def.function.parameters.properties.path.description.length, 160);
  assert.equal(def.function.parameters.properties.n.minimum, undefined);
  assert.deepEqual(def.function.parameters.required, ["path"]);
  assert.deepEqual(def.function.parameters.properties.mode.enum, ["fast", "full"], "primitive arrays survive slimming");
  assert.equal(spec.inputSchema.properties.path.pattern, "^a", "original schema untouched for server validation");
  assert.deepEqual(slimToolSchema(null), { type: "object", properties: {} });
});

function fakeGroup(provider, models, keys, handler) {
  return { provider, models, keys, createClient: (key, model) => handler(key, model) };
}
const httpError = (status, upstream = null) => new ProviderHttpError(status, 0, null, upstream);

test("router sticks to the last successful candidate within the instance", async () => {
  clearProviderNegativeCache();
  const order = [];
  let firstRound = true;
  const provider = new ResilientProvider([
    fakeGroup("sticky-a", ["m1", "m2"], ["k1"], (_key, model) => ({
      completeDetailed: async () => {
        order.push(model);
        if (firstRound && model === "m1") throw httpError(500);
        return { text: "ok-" + model };
      },
    })),
  ], { sleep: async () => {} });
  assert.equal((await provider.completeDetailed([])).text, "ok-m2");
  firstRound = false;
  order.length = 0;
  assert.equal((await provider.completeDetailed([])).text, "ok-m2");
  assert.deepEqual(order, ["m2"], "second round starts at the sticky candidate, not the head");
});

test("router negative-caches 400 models and 401 keys across instances for the isolate", async () => {
  clearProviderNegativeCache();
  const tried = [];
  const make = () => new ResilientProvider([
    fakeGroup("neg-a", ["bad-model", "good-model"], ["k1"], (_key, model) => ({
      completeDetailed: async () => { tried.push(model); if (model === "bad-model") throw httpError(400); return { text: "ok" }; },
    })),
  ], { sleep: async () => {} });
  await make().completeDetailed([]);
  tried.length = 0;
  await make().completeDetailed([]);
  assert.deepEqual(tried, ["good-model"], "400 model skipped from negative cache");

  clearProviderNegativeCache();
  const keyTried = [];
  const makeKeys = () => new ResilientProvider([
    fakeGroup("neg-b", ["m1"], ["bad-key", "good-key"], (key) => ({
      completeDetailed: async () => { keyTried.push(key); if (key === "bad-key") throw httpError(401); return { text: "ok" }; },
    })),
  ], { sleep: async () => {} });
  await makeKeys().completeDetailed([]);
  keyTried.length = 0;
  await makeKeys().completeDetailed([]);
  assert.deepEqual(keyTried, ["good-key"], "401 key index skipped from negative cache");
});

test("router 413 skips the whole provider and attempts cap at 8", async () => {
  clearProviderNegativeCache();
  const tried = [];
  const provider = new ResilientProvider([
    fakeGroup("big-a", ["m1", "m2"], ["k1", "k2"], (_key, model) => ({
      completeDetailed: async () => { tried.push("big-a:" + model); throw httpError(413); },
    })),
    fakeGroup("big-b", ["m1"], ["k1"], () => ({ completeDetailed: async () => ({ text: "ok" }) })),
  ], { sleep: async () => {} });
  assert.equal((await provider.completeDetailed([])).text, "ok");
  assert.deepEqual(tried, ["big-a:m1"], "413 does not replay against other keys/models of the provider");

  clearProviderNegativeCache();
  let attempts = 0;
  const capped = new ResilientProvider([
    fakeGroup("cap-a", ["m1", "m2", "m3", "m4", "m5"], ["k1", "k2", "k3"], () => ({
      completeDetailed: async () => { attempts += 1; throw httpError(500); },
    })),
  ], { sleep: async () => {} });
  await assert.rejects(capped.completeDetailed([]), /provider_all_unavailable/);
  assert.equal(attempts, 8);
  assert.equal(capped.attempts.length, 8);
  assert.ok(capped.attempts.every((a) => typeof a.ms === "number" && a.status === 500 && a.errorCode === "500"));
});

test("router first-token timeout fails over before anything is shown; late tokens are suppressed", async () => {
  clearProviderNegativeCache();
  const seen = [];
  const provider = new ResilientProvider([
    fakeGroup("slow-a", ["m1"], ["k1"], () => ({
      completeStreamDetailed: async (_messages, options) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        await options.onToken("late-duplicate");
        return { text: "late-duplicate" };
      },
    })),
    fakeGroup("fast-b", ["m1"], ["k1"], () => ({
      completeStreamDetailed: async (_messages, options) => { await options.onToken("你好"); return { text: "你好" }; },
    })),
  ], { sleep: async () => {} });
  const detail = await provider.completeDetailed([], { onToken: async (t) => { seen.push(t); }, firstTokenTimeoutMs: 15 });
  assert.equal(detail.text, "你好");
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(seen, ["你好"], "abandoned attempt never emits into the stream");
  assert.equal(provider.attempts[0].errorCode, "first_token_timeout");
  assert.equal(typeof provider.attempts[1].ttftMs, "number");
});

test("router attempt log carries sanitized upstream code/message without key material", async () => {
  clearProviderNegativeCache();
  const provider = new ResilientProvider([
    fakeGroup("err-a", ["m1"], ["k1"], () => ({
      completeDetailed: async () => { throw httpError(400, { code: "invalid_request", message: "bad field, Bearer secret-token-value" }); },
    })),
    fakeGroup("err-b", ["m1"], ["k1"], () => ({ completeDetailed: async () => ({ text: "ok" }) })),
  ], { sleep: async () => {} });
  await provider.completeDetailed([]);
  const attempt = provider.attempts[0];
  assert.equal(attempt.status, 400);
  assert.equal(attempt.errorCode, "invalid_request");
  assert.match(attempt.upstreamMessage, /bad field/);
  assert.equal(attempt.upstreamMessage.includes("secret-token-value"), false);
});

test("single-key provider still streams tokens through the router", async () => {
  clearProviderNegativeCache();
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  try {
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"好，"}}]}\n\n'));
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"我查一下。"}}]}\n\n'));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
    const provider = getProvider({ PROVIDER: "groq", AI_API_KEY: "single-key" });
    assert.ok(provider instanceof ResilientProvider);
    const seen = [];
    const detail = await provider.completeDetailed([{ role: "user", content: "hi" }], { onToken: (t) => { seen.push(t); } });
    assert.deepEqual(seen, ["好，", "我查一下。"]);
    assert.equal(detail.text, "好，我查一下。");
  } finally { globalThis.fetch = originalFetch; }
});

test("assistant stream appends rounds as paragraphs and hasWork only counts tool_call rows", () => {
  const body = { textContent: "" };
  const element = { dataset: {}, classList: { add() {}, remove() {} }, querySelector: () => body, remove() {} };
  const stream = createAssistantStream({ container: { append() {}, querySelector: () => null }, createElement: () => element });
  stream.begin("turn-1");
  stream.applyDelta({ text: "好，我查一下当前分支。", turnId: "turn-1", round: 0, offset: 0 });
  stream.applyDelta({ text: "当前在 main。", turnId: "turn-1", round: 1, offset: 0 });
  assert.equal(body.textContent, "好，我查一下当前分支。\n\n当前在 main。");

  const ws = createWorkSummary({ api: { taskEventsUrl: () => "/e" }, EventSourceImpl: class { addEventListener() {} close() {} } });
  ws.track({ taskId: "t-work", repo: "o/r", status: "RUNNING" }, { subscribe: false });
  ws.event("t-work", { seq: 1, type: "step", data: { id: "s1", title: "step", status: "in_progress" } });
  ws.event("t-work", { seq: 2, type: "ci", data: { status: "pending" } });
  assert.equal(ws.hasWork("t-work"), false, "step/ci rows alone are not work");
  ws.event("t-work", { seq: 3, type: "tool.call.started", data: { toolCallId: "tc-1", tool: "workspace_exec", commands: ["git branch"] } });
  assert.equal(ws.hasWork("t-work"), true);
  const running = formatWorkSummaryText(ws.state("t-work"), Date.now() + 3000);
  assert.match(running.label, /^正在工作 \d+秒 · Ran git branch$/);
  const state = createTaskState({ taskId: "t-done", repo: "o/r", status: "CHAT", createdAt: "2026-01-01T00:00:00.000Z" });
  reduceTaskEvent(state, { seq: 1, type: "tool.call.finished", at: "2026-01-01T00:00:05.000Z", data: { toolCallId: "tc-9", tool: "workspace_exec", ok: true, durationMs: 5000 } });
  state.finishedAt = "2026-01-01T00:00:05.000Z";
  assert.equal(formatWorkSummaryText(state).label, "工作了5秒");
});

test("send queue accepts while busy, drains in order with original turnIds, rejects while loading", async () => {
  let busy = true;
  const ran = [];
  const rendered = [];
  const queue = createSendQueue({
    run: async (text, _repo, item) => { ran.push([text, item?.turnId || null]); },
    renderQueued: (item) => rendered.push(item.text),
    isBusy: () => busy,
    isLoading: () => false,
  });
  assert.equal(queue.submit("第二条", "o/r"), true);
  assert.equal(queue.submit("第三条", "o/r"), true);
  assert.deepEqual(rendered, ["第二条", "第三条"]);
  assert.equal(queue.size(), 2);
  busy = false;
  queue.drain();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(ran.map(([text]) => text), ["第二条", "第三条"]);
  assert.ok(ran.every(([, turnId]) => typeof turnId === "string" && turnId.length === 36));

  const loadingQueue = createSendQueue({ run: async () => {}, isBusy: () => false, isLoading: () => true, onLoading: () => {} });
  assert.equal(loadingQueue.submit("先别发", "o/r"), false, "not accepted -> composer keeps the text");
});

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

test("backend returns 202 queued for a second turn while one is pending and stores nothing", async () => {
  const REPO = "tianxin1300/openmanus-v2";
  const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access",
    capabilitySet: ["chat:send", "task:read", "task:create", "task:approve", "task:advance", "audit:append", "provider:invoke", "workspace:exec"] };
  const envRef = { env: null };
  const tasks = new Map(); const audits = new Map();
  envRef.env = {
    ...githubAppTestBindings([REPO]),
    TASKS: { idFromName: (k) => k, get(k) {
      if (!tasks.has(k)) tasks.set(k, new TaskRecord({ storage: makeStorage() }, envRef.env));
      const rec = tasks.get(k);
      return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
    } },
    AUDITS: { idFromName: (k) => k, get(k) {
      if (!audits.has(k)) audits.set(k, new AuditRecord({ storage: makeStorage() }, envRef.env));
      const rec = audits.get(k);
      return { fetch: (u, i) => rec.fetch(u instanceof Request ? u : new Request(u, i)) };
    } },
  };
  const env = envRef.env;
  const id = "chat-55555555-5555-4555-8555-555555555555";
  const pendingTurnId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa9";
  const queuedTurnId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa10";
  await createTaskRecord(env, {
    taskId: id, userId: USER.userId, repo: REPO, threadType: "chat", status: "CHAT", version: 1,
    ref: "main", parentTaskId: null, correlationId: "corr-q", rootThreadId: id, error: null, attachments: [],
    instruction: "git branch",
    messages: [{ role: "user", content: "git branch", at: new Date().toISOString(), turnId: pendingTurnId, deliveryState: "pending" }],
    steps: [], diff: [], branch: null, pr: null,
    lastTurnId: pendingTurnId, lastTurnStatus: "pending",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const res = await handleChatTurn(new Request("https://v2.example.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "你还在吗", repo: REPO, threadId: id, conversationId: id, turnId: queuedTurnId }),
  }), env, USER);
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.kind, "queued");
  assert.equal(body.pendingTurnId, pendingTurnId);
  const stored = await (await taskRecordStub(env, USER.userId, REPO, id).fetch("https://task-record.internal/get")).json();
  assert.equal(stored.lastTurnId, pendingTurnId, "queued turn must not overwrite lastTurnId");
  assert.equal(stored.messages.length, 1, "queued user message is not stored until resend");
  assert.equal(stored.messages.some((m) => m.turnId === queuedTurnId), false);
});

test("Devin action labels map by tool name and thought never fabricates a duration", () => {
  assert.equal(classifyActionKind({ tool: "workspace_exec", command: "git branch" }), "command");
  assert.equal(classifyActionKind({ tool: "get_file" }), "read");
  assert.equal(classifyActionKind({ tool: "list_directory" }), "read");
  assert.equal(classifyActionKind({ tool: "search_code" }), "search");
  assert.equal(classifyActionKind({ tool: "get_pr" }), "mcp");
  assert.equal(formatActionLabel({ kind: "read", path: "frontend/js/app.mjs" }), "Read frontend/js/app.mjs");
  assert.equal(formatActionLabel({ kind: "search", query: "rotationFor" }), "Searched rotationFor");
  assert.equal(formatActionLabel({ kind: "mcp", tool: "get_pr" }), "Called get_pr on MCP");
  assert.equal(formatActionLabel({ kind: "thought" }), "Thought", "no duration -> no invented seconds");
  const state = createTaskState({ taskId: "t-thought", repo: "o/r", status: "EXECUTING" });
  reduceTaskEvent(state, { seq: 1, type: "thought", data: { text: "thinking" } });
  assert.equal(state.steps.length, 0, "thought without durationMs creates no row");
  reduceTaskEvent(state, { seq: 2, type: "thought", data: { durationMs: 1000 } });
  assert.equal(formatActionLabel(state.steps[0]), "Thought for 1s");
  reduceTaskEvent(state, { seq: 3, type: "tool.call.started", data: { toolCallId: "tc-dir", tool: "list_directory", args: JSON.stringify({ path: "frontend/js" }) } });
  assert.equal(formatActionLabel(state.steps.find((s) => s.key === "tool:tc-dir")), "Read frontend/js");
});

test("out-of-order finished, late started/output and duplicate events stay one row per tool_call id", () => {
  const state = createTaskState({ taskId: "t-ooo", repo: "o/r", status: "EXECUTING", createdAt: "2026-01-01T00:00:00.000Z" });
  // finished arrives before started/output for the same call id.
  reduceTaskEvent(state, { seq: 1, type: "tool.call.finished", at: "2026-01-01T00:00:04.000Z", data: { toolCallId: "tc-x", tool: "workspace_exec", ok: true, commands: ["git branch"], durationMs: 4000, result: "main" } });
  reduceTaskEvent(state, { seq: 2, type: "tool.call.started", at: "2026-01-01T00:00:01.000Z", data: { toolCallId: "tc-x", tool: "workspace_exec", commands: ["git branch"] } });
  reduceTaskEvent(state, { seq: 3, type: "output", data: { toolCallId: "tc-x", index: 0, stream: "stdout", lines: ["\u001b[32mmain\u001b[0m"] } });
  // Duplicate finished (new seq, same call id + same result) must not add a row or duplicate lines.
  reduceTaskEvent(state, { seq: 4, type: "tool.call.finished", at: "2026-01-01T00:00:04.000Z", data: { toolCallId: "tc-x", tool: "workspace_exec", ok: true, commands: ["git branch"], durationMs: 4000, result: "main" } });
  const rows = state.steps.filter((s) => s.toolCallId === "tc-x");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, "tool:tc-x");
  assert.equal(rows[0].status, "completed", "late started must not flip a finished row back to running");
  assert.equal(formatActionLabel(rows[0]), "Ran git branch");
  assert.deepEqual(rows[0].lines, ["main"]);
  // A second call's output never lands in the first call's row.
  reduceTaskEvent(state, { seq: 5, type: "output", data: { toolCallId: "tc-y", index: 0, stream: "stdout", lines: ["from-y"] } });
  assert.deepEqual(state.steps.find((s) => s.key === "tool:tc-y").lines, ["from-y"]);
  assert.deepEqual(rows[0].lines, ["main"]);
});

test("assistant delta offset dedupe drops replayed and overlapping chunks", () => {
  const body = { textContent: "" };
  const element = { dataset: {}, classList: { add() {}, remove() {} }, querySelector: () => body, remove() {} };
  const stream = createAssistantStream({ container: { append() {}, querySelector: () => null }, createElement: () => element });
  stream.begin("turn-dedupe");
  assert.equal(stream.applyDelta({ text: "好，我查", turnId: "turn-dedupe", round: 0, offset: 0 }), true);
  assert.equal(stream.applyDelta({ text: "好，我查", turnId: "turn-dedupe", round: 0, offset: 0 }), false, "full replay dropped");
  assert.equal(stream.applyDelta({ text: "查一下。", turnId: "turn-dedupe", round: 0, offset: 3 }), true, "overlap trimmed");
  assert.equal(body.textContent, "好，我查一下。");
  const state = createTaskState({ taskId: "t-delta", repo: "o/r", status: "RUNNING" });
  reduceTaskEvent(state, { seq: 1, type: "assistant.delta", data: { text: "好，我查", round: 0, offset: 0 } });
  reduceTaskEvent(state, { seq: 2, type: "assistant.delta", data: { text: "查一下。", round: 0, offset: 3 } });
  assert.equal(state.streamingText, "好，我查一下。");
});

test("summary line takes +N -M from task diff without double-counting step stats", () => {
  const state = createTaskState({ taskId: "t-diff", repo: "o/r", status: "EXECUTING", createdAt: "2026-01-01T00:00:00.000Z" });
  reduceTaskEvent(state, { seq: 1, type: "tool.call.finished", at: "2026-01-01T00:00:05.000Z", data: { toolCallId: "tc-e", tool: "update_file", ok: true, result: JSON.stringify({ additions: 21, deletions: 7 }) } });
  applyTaskSummary(state, { status: "DELIVERED", updatedAt: "2026-01-01T00:03:51.000Z", diff: [{ path: "src/a.mjs", additions: 21, deletions: 7 }] });
  const done = formatWorkSummaryText(state);
  assert.equal(done.label + done.diffText, "工作了3分51秒 +21 -7");
});

test("markdown table keeps trailing paragraph and attachment cards do not duplicate", async () => {
  const { enhanceMarkdownTables, enhanceAssistantMessage } = await import("../../frontend/js/messages.mjs");
  const prevDoc = globalThis.document;
  const makeEl = (tag) => ({
    tag, className: "", children: [], textContent: "", listeners: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(k, fn) { this.listeners[k] = fn; },
    append(...n) { this.children.push(...n); }, replaceChildren(...n) { this.children = [...n]; },
    splice(...a) { return this.children.splice(...a); },
  });
  globalThis.document = { createElement: makeEl, createTextNode: (t) => ({ textContent: t }) };
  try {
    const pEl = makeEl("p");
    pEl.textContent = "| A | B |\n| --- | --- |\n| <script>x</script> | v2 |\n表后说明";
    const root = makeEl("div"); root.children.push(pEl);
    enhanceMarkdownTables(root);
    assert.equal(root.children[0].tag, "table");
    assert.equal(root.children[0].children[1].children[0].children[0].textContent, "<script>x</script>", "cell text stays text, never HTML");
    assert.equal(root.children[1].textContent, "表后说明", "text after table is not dropped");
    const bodyEl = makeEl("div"); bodyEl.className = "msg-body";
    const appended = [];
    const msgEl = {
      querySelector: (sel) => (sel === ".msg-body" ? bodyEl : appended.find((c) => c.className === "doc-attach-card") || null),
      append: (...n) => appended.push(...n),
    };
    bodyEl.after = (...n) => appended.push(...n);
    const files = [{ path: "docs/report.md", content: "x".repeat(300) }];
    enhanceAssistantMessage(msgEl, files);
    enhanceAssistantMessage(msgEl, files);
    assert.equal(appended.filter((c) => c.className === "doc-attach-card").length, 1, "re-enhance must not stack cards");
  } finally { globalThis.document = prevDoc; }
});
