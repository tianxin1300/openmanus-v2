// Persistent chat loop, segment 1: the chat turn is a durable state
// machine advanced one model round per DO chat alarm, never bound to
// the HTTP request. Test names carry the invariant numbers they guard.
import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, getTaskRecord, updateTaskRecord, taskRecordStub } from "../../src/workflow/task-store.mjs";
import { handleChat } from "../../src/orchestrator/entry.mjs";
import { advanceChatTurn } from "../../src/orchestrator/chat-loop-runner.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
import { decideTaskApproval as decideTaskApprovalRaw } from "../../src/orchestrator/approval-decision.mjs";
// Decision acks immediately; execution runs on the chat alarm lane.
const decideTaskApproval = async (...args) => settleQueuedChat(args[3], await decideTaskApprovalRaw(...args));
import { deterministicCommitReport, executeConfirmedCommand } from "../../src/orchestrator/command-execution.mjs";
import {
  CHAT_TURN_STATES, canChatTurnTransition, assertChatTurnTransition,
  isChatTurnActive, isChatTurnTerminal,
} from "../../src/contracts/v1/task-state.mjs";
import { resolveApprovalCardElement, resolvedApprovalLinesFromEvents, mountResolvedApprovalLines } from "../../frontend/js/approval-card.mjs";
import { createChatTurnWaiter } from "../../frontend/js/api.mjs";
import { formatTaskStepMeta } from "../../frontend/js/summary-format.mjs";
import { clearProviderNegativeCache } from "../../src/providers/router.mjs";

const REPO = "org-a/repo-a";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access", email: "owner@example.com" };
const TRIGGER = '执行 workspace_exec 写批：在任务分支创建文件 docs/exec-loop-probe-20261227.md，内容一行 "exec loop probe 2026-12-27"，然后 git status';
const SPECS = [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object", properties: { repo: { type: "string" }, pr_number: { type: "number" } } } }];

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
function makeEnv() {
  clearProviderNegativeCache();
  const env = {
    ...githubAppTestBindings([REPO]),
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
const readEvents = async (env, task, after = 0) =>
  (await taskRecordStub(env, task.userId, task.repo, task.taskId).fetch("https://task.internal/events?after=" + after)).json();

test("铁律八 chat turn state machine: legal chain passes, illegal jumps throw", () => {
  const chain = ["queued", "planning", "model_turn", "tool_call", "awaiting_approval", "executing", "verifying", "done"];
  for (let i = 0; i + 1 < chain.length; i += 1) {
    assert.equal(canChatTurnTransition(chain[i], chain[i + 1]), true, chain[i] + "->" + chain[i + 1]);
    assertChatTurnTransition(chain[i], chain[i + 1]);
  }
  for (const terminal of ["done", "failed", "cancelled"]) {
    assert.equal(isChatTurnTerminal(terminal), true);
    assert.equal(isChatTurnActive(terminal), false);
    assert.throws(() => assertChatTurnTransition(terminal, "planning"), /invalid_chat_turn_transition/);
  }
  assert.throws(() => assertChatTurnTransition("awaiting_approval", "queued"), /invalid_chat_turn_transition/);
  assert.throws(() => assertChatTurnTransition("planning", "queued"), /invalid_chat_turn_transition/);
  assert.equal(isChatTurnActive("awaiting_approval"), false, "parked on a card is not alarm-active");
  assert.deepEqual([...CHAT_TURN_STATES].sort(),
    ["awaiting_approval", "cancelled", "done", "executing", "failed", "model_turn", "planning", "queued", "tool_call", "verifying"]);
});

test("铁律八 DO update validates chatTurn transitions; same-state and new-turn reopen pass", async () => {
  const env = makeEnv();
  const now = new Date().toISOString();
  const task = await createTaskRecord(env, {
    taskId: "chat-state-1", userId: USER.userId, repo: REPO, ref: "main", threadType: "chat",
    status: "CHAT", version: 1, instruction: "x", messages: [], attachments: [], steps: [], diff: [],
    branch: null, pr: null, error: null, createdAt: now, updatedAt: now,
    chatTurn: { turnId: "turn-a", state: "queued", mode: "task", steps: [] },
  });
  // Same-state patch (lease/step bookkeeping) always passes.
  let saved = await updateTaskRecord(env, task, null, { chatTurn: { turnId: "turn-a", state: "queued", mode: "task", steps: [], round: 0 } });
  saved = await updateTaskRecord(env, saved, null, { chatTurn: { turnId: "turn-a", state: "done", mode: "task", steps: [] } });
  // Illegal same-turn jump out of a terminal state is refused by the DO.
  await assert.rejects(
    () => updateTaskRecord(env, saved, null, { chatTurn: { turnId: "turn-a", state: "planning", mode: "task", steps: [] } }),
    /invalid_chat_turn_transition:done->planning/);
  // A new turnId may reopen at queued after a terminal state.
  saved = await updateTaskRecord(env, saved, null, { chatTurn: { turnId: "turn-b", state: "queued", mode: "task", steps: [] } });
  assert.equal(saved.chatTurn.state, "queued");
  // Unknown states never persist.
  await assert.rejects(
    () => updateTaskRecord(env, saved, null, { chatTurn: { turnId: "turn-b", state: "pending", mode: "task", steps: [] } }),
    /invalid_chat_turn_state:pending/);
});

test("铁律九 ordinary chat stays synchronous with zero tools and a done chatTurn", async () => {
  const env = makeEnv();
  let modelCalls = 0, sawTools = null, listCalls = 0;
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed(_msgs, opts = {}) { modelCalls += 1; sawTools = opts.tools; return { text: "你好，我在。", tool_calls: [] }; },
  };
  const res = await handleChat(chatRequest({ message: "你好", repo: REPO }), env, USER, {
    provider, listSpecs: async () => { listCalls += 1; return SPECS; },
  });
  assert.equal(res.status, 200, "ordinary chat never enqueues");
  const body = await res.json();
  assert.equal(body.reply, "你好，我在。");
  assert.equal(body.toolsMounted, false);
  assert.deepEqual(body.toolCalls, []);
  assert.equal(modelCalls, 1);
  assert.equal(sawTools, undefined, "no tools offered to the model");
  assert.equal(listCalls, 0, "tool specs are not even listed");
  const record = await getTaskRecord(env, USER.userId, REPO, body.threadId);
  assert.equal(record.chatTurn.state, "done");
  assert.equal(record.chatTurn.mode, "chat");
});

test("铁律六 task intent enqueues 202 without running the model; chatTurn queued is durable", async () => {
  const env = makeEnv();
  let modelCalls = 0;
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() { modelCalls += 1; return { text: "好的，这件事我记下了。", tool_calls: [] }; },
  };
  const res = await handleChat(chatRequest({ message: "查一下 PR #94 状态", repo: REPO }), env, USER, {
    provider, listSpecs: async () => SPECS,
    callTool: async () => ({ content: [{ type: "text", text: "{}" }] }),
  });
  assert.equal(res.status, 202);
  const body = await res.json();
  assert.equal(body.kind, "queued_task");
  assert.ok(body.threadId);
  assert.equal(modelCalls, 0, "the request must not run the loop");
  const record = await getTaskRecord(env, USER.userId, REPO, body.threadId);
  assert.equal(record.chatTurn.state, "queued");
  assert.equal(record.chatTurn.mode, "task");
  assert.equal(record.chatTurn.message, "查一下 PR #94 状态");
  assert.ok(record.messages.some((m) => m.role === "user" && m.content === "查一下 PR #94 状态"));
  // One alarm step finishes it and emits the terminal event.
  const stepped = await advanceChatTurn(env, record);
  assert.equal(stepped.outcome, "done");
  assert.equal(modelCalls, 1);
  const after = await getTaskRecord(env, USER.userId, REPO, body.threadId);
  assert.equal(after.chatTurn.state, "done");
  assert.equal(after.chatTurn.reply, "好的，这件事我记下了。");
  const { events } = await readEvents(env, after);
  const finished = events.filter((e) => e.type === "chat.turn.finished");
  assert.equal(finished.length, 1);
  assert.equal(finished[0].data.state, "done");
  assert.equal(finished[0].data.reply, "好的，这件事我记下了。");
});

function twoRoundProvider(calls) {
  let round = 0;
  return {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() {
      round += 1; calls.push(round);
      if (round === 1) return { text: "", tool_calls: [{ id: "tc-1", name: "get_pr", arguments: { repo: REPO, pr_number: 94 } }] };
      if (round === 2) return { text: "", tool_calls: [{ id: "tc-2", name: "get_pr", arguments: { repo: REPO, pr_number: 95 } }] };
      return { text: "两个 PR 都查完了。", tool_calls: [] };
    },
  };
}

test("铁律四 alarm steps persist every round verbatim; refresh-equivalent resume never re-runs tools", async () => {
  const env = makeEnv();
  const modelRounds = [], toolRuns = [];
  const provider = twoRoundProvider(modelRounds);
  const deps = {
    provider, listSpecs: async () => SPECS,
    callTool: async (_env, name, args) => {
      toolRuns.push(name + ":" + args.pr_number);
      return { content: [{ type: "text", text: JSON.stringify({ number: args.pr_number, state: "closed" }) }] };
    },
  };
  const res = await handleChat(chatRequest({ message: "查一下 PR #94 和 PR #95 状态", repo: REPO }), env, USER, deps);
  assert.equal(res.status, 202);
  const { threadId } = await res.json();

  // Step 1 (one model round), then simulate a process death + refresh:
  // re-read the record cold and advance with fresh deps only.
  let record = await getTaskRecord(env, USER.userId, REPO, threadId);
  const step1 = await advanceChatTurn(env, record);
  assert.equal(step1.outcome, "suspended");
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "planning");
  assert.equal(record.chatTurn.steps.length, 1);
  assert.equal(record.chatTurn.steps[0].toolCalls[0].name, "get_pr");
  assert.deepEqual(record.chatTurn.steps[0].toolCalls[0].arguments, { repo: REPO, pr_number: 94 });
  assert.ok(Number.isFinite(record.chatTurn.steps[0].durationMs));
  assert.ok(record.chatTurn.messages.length > 0, "loop messages persist for resume");
  assert.equal(record.chatTurn.executedCalls.length, 1);

  const step2 = await advanceChatTurn(env, record, deps);
  assert.equal(step2.outcome, "suspended");
  const step3 = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId), deps);
  assert.equal(step3.outcome, "done");
  assert.deepEqual(toolRuns, ["get_pr:94", "get_pr:95"], "completed tool calls never re-run on resume");
  assert.deepEqual(modelRounds, [1, 2, 3]);
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "done");
  assert.equal(record.chatTurn.steps.length, 3);
  assert.equal(record.chatTurn.reply, "两个 PR 都查完了。");

  // Event seq replay: afterSeq returns the tail with no loss or dupes.
  const all = (await readEvents(env, record)).events;
  const seqs = all.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
  const mid = seqs[Math.floor(seqs.length / 2)];
  const tail = (await readEvents(env, record, mid)).events;
  assert.deepEqual(tail.map((e) => e.seq), seqs.filter((s) => s > mid));
  assert.equal(all.filter((e) => e.type === "chat.turn.finished").length, 1);
});

test("铁律二/三 explicit trigger: enqueue then one zero-model step parks awaiting_approval durably", async () => {
  const env = makeEnv();
  let modelCalls = 0;
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() { modelCalls += 1; return { text: "不该被调用", tool_calls: [] }; },
  };
  const res = await handleChat(chatRequest({ message: TRIGGER, repo: REPO }), env, USER, {
    provider, listSpecs: async () => SPECS,
  });
  assert.equal(res.status, 202);
  const { threadId } = await res.json();
  assert.equal(modelCalls, 0);
  const stepped = await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  assert.equal(stepped.outcome, "awaiting_approval");
  assert.equal(modelCalls, 0, "template path reaches the card with zero model calls");
  const record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "awaiting_approval");
  assert.ok(record.chatTurn.pendingAction?.actionId, "pending action persists on the turn");
  assert.ok(record.pendingAction?.approvalCard, "approval card persists on the record");
  const { events } = await readEvents(env, record);
  const finished = events.filter((e) => e.type === "chat.turn.finished");
  assert.equal(finished.length, 1);
  assert.equal(finished[0].data.state, "awaiting_approval");
  assert.ok(finished[0].data.approvalCard, "card rides the finished event for the waiter");
  return { env, record };
});

// Minimal DOM double: just enough for approval-card line mounting.
function fakeEl(tag = "div") {
  const el = {
    tag, className: "", dataset: {}, children: [], textContent: "", parentElement: null,
    append(...nodes) { for (const n of nodes) { n.parentElement = el; el.children.push(n); } },
    insertBefore(node, ref) {
      node.parentElement = el;
      const i = el.children.indexOf(ref);
      if (i < 0) el.children.push(node); else el.children.splice(i, 0, node);
    },
    remove() {
      const p = el.parentElement;
      if (p) p.children = p.children.filter((c) => c !== el);
    },
    replaceWith(node) {
      const p = el.parentElement;
      if (!p) return;
      const i = p.children.indexOf(el);
      node.parentElement = p;
      if (i >= 0) p.children[i] = node;
    },
    querySelector(selector) { return queryAll(el, selector)[0] || null; },
  };
  return el;
}
function matches(el, selector) {
  const attr = selector.match(/\[data-([a-z-]+)="([^"]*)"\]/);
  const classes = selector.replace(/\[[^\]]*\]/g, "").split(".").filter(Boolean);
  if (!classes.every((c) => el.className.split(/\s+/).includes(c))) return false;
  if (attr) {
    const key = attr[1].replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    if (String(el.dataset[key] ?? "") !== attr[2]) return false;
  }
  return true;
}
function queryAll(root, selector) {
  const out = [];
  const walk = (el) => { for (const c of el.children) { if (matches(c, selector)) out.push(c); walk(c); } };
  walk(root);
  return out;
}
function fakeDocument(conv) {
  return {
    createElement: (tag) => fakeEl(tag),
    querySelector: (sel) => (sel === "#conversation" ? conv : conv.querySelector(sel)),
  };
}

test("铁律三 approval card collapses in place to one summary line, result after it", () => {
  const conv = fakeEl();
  const prevDoc = globalThis.document;
  globalThis.document = fakeDocument(conv);
  try {
    const cardEl = fakeEl(); cardEl.className = "approval-card"; cardEl.dataset.actionId = "act-1";
    conv.append(cardEl);
    const line = resolveApprovalCardElement(cardEl, null, null, "approved", {
      actionId: "act-1", commands: ["git status", "git add docs/a.md"], branch: "code/task-1", toolName: "workspace_exec",
    });
    const result = fakeEl(); result.className = "message assistant"; result.textContent = "文件已提交";
    conv.append(result);
    assert.equal(conv.children.length, 2, "card replaced, not duplicated");
    assert.equal(conv.children[0], line, "summary keeps the card's timeline position");
    assert.equal(line.className, "approval-card-resolved-line");
    assert.match(line.textContent, /已批准/);
    assert.doesNotMatch(line.textContent, /条命令|code\/task-1/);
    assert.equal(conv.children[1], result, "result message stays after the line");
  } finally { globalThis.document = prevDoc; }
});

test("铁律三/六 refresh rebuild: persisted tool.approval.resolved replays one line before the result, never re-expands", async () => {
  const env = makeEnv();
  const provider = {
    provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
    async completeDetailed() { return { text: "不该被调用", tool_calls: [] }; },
  };
  const res = await handleChat(chatRequest({ message: TRIGGER, repo: REPO, turnId: "00000000-0000-4000-8000-000000000777" }), env, USER, {
    provider, listSpecs: async () => SPECS,
  });
  const { threadId } = await res.json();
  await advanceChatTurn(env, await getTaskRecord(env, USER.userId, REPO, threadId));
  let record = await getTaskRecord(env, USER.userId, REPO, threadId);
  const actionId = record.pendingAction.actionId;
  const turnId = record.chatTurn.turnId;
  const url = new URL("https://v2.example.com/api/tasks/" + threadId + "/approval?repo=" + encodeURIComponent(REPO));
  const decision = await decideTaskApproval(threadId, new Request(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ actionId, decision: "reject" }),
  }), url, env, USER);
  assert.equal(decision.status, 200, await decision.clone().text());
  record = await getTaskRecord(env, USER.userId, REPO, threadId);
  assert.equal(record.chatTurn.state, "done", "decision settles the parked turn");
  assert.equal(record.pendingAction, null);

  // The decision is a persisted event carrying the summary facts.
  const { events } = await readEvents(env, record);
  const resolved = events.filter((e) => e.type === "tool.approval.resolved");
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].data.actionId, actionId);
  assert.equal(resolved[0].data.decision, "rejected");
  assert.equal(resolved[0].data.turnId, "00000000-0000-4000-8000-000000000777");
  assert.ok(Array.isArray(resolved[0].data.commands) && resolved[0].data.commands.length > 0);
  const lines = resolvedApprovalLinesFromEvents(events);
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /已拒绝/);

  // Simulate refresh: fresh timeline with only the result message, then
  // replay the persisted events. The line rebuilds before the result;
  // replaying again does not duplicate or re-expand a card.
  const conv = fakeEl();
  const result = fakeEl(); result.className = "message assistant"; result.dataset.turnId = resolved[0].data.turnId;
  result.textContent = "已拒绝执行";
  conv.append(result);
  const prevDoc = globalThis.document;
  globalThis.document = fakeDocument(conv);
  try {
    const mounted = mountResolvedApprovalLines(events, globalThis.document);
    assert.equal(mounted.length, 1);
    assert.equal(conv.children.length, 2);
    assert.equal(conv.children[0].className, "approval-card-resolved-line");
    assert.match(conv.children[0].textContent, /已拒绝/);
    assert.equal(conv.children[1], result, "summary sits before the result message");
    const again = mountResolvedApprovalLines(events, globalThis.document);
    assert.equal(again.length, 0, "second replay mounts nothing new");
    assert.equal(conv.children.length, 2);
    assert.equal(conv.querySelector(".approval-card"), null, "resolved card never re-expands");
  } finally { globalThis.document = prevDoc; }
});

test("铁律四 commit report is deterministic: landed files are never narrated as untracked", async () => {
  const report = deterministicCommitReport({
    branch: "code/task-9", beforeSha: "a".repeat(40), afterSha: "b".repeat(40),
    changedPaths: ["docs/a.md"], commands: ["git status"], ok: true,
  });
  assert.match(report, /位置：任务分支 `code\/task-9`/);
  assert.match(report, new RegExp("b".repeat(40)));
  assert.equal(deterministicCommitReport({
    branch: "code/task-9", beforeSha: "a".repeat(40), afterSha: "a".repeat(40),
    changedPaths: ["docs/a.md"], ok: true,
  }), null, "no head movement, no commit claim");

  // Non-explicit path: even if the model would call the file untracked,
  // a moved head + changedPaths yields the server report, model unused.
  let modelCalls = 0;
  const result = await executeConfirmedCommand({
    env: {}, user: USER, repo: REPO,
    task: { taskId: "chat-report-1", status: "CHAT" },
    commands: ["git status"], branch: "code/task-9",
    provider: { async complete() { modelCalls += 1; return "docs/a.md 还是未跟踪文件，暂无可提交。"; } },
    principal: { ...USER },
    executeWorkspace: async () => ({
      ok: true, status: "completed", logs: ["?? docs/a.md"],
      before_sha: "a".repeat(40), after_sha: "b".repeat(40), changed_paths: ["docs/a.md"],
      dispatch_ms: 120, runner_ms: 41000, return_ms: 300,
    }),
    ensureWriteBranchImpl: async () => {},
  });
  assert.match(result.reply, /位置：任务分支 `code\/task-9`/);
  assert.doesNotMatch(result.reply, /未跟踪|暂无可提交/);
  assert.equal(modelCalls, 0, "deterministic report skips the narration model");
  assert.equal(result.execution.before_sha, "a".repeat(40));
  assert.deepEqual(result.execution.changed_paths, ["docs/a.md"]);
});

test("铁律四 exec segment timings surface in the action detail", () => {
  const meta = formatTaskStepMeta({ durationMs: 41420, dispatchMs: 120, runnerMs: 41000, returnMs: 300 });
  assert.match(meta, /派发/);
  assert.match(meta, /Runner/);
  assert.match(meta, /返回/);
});

test("铁律六 frontend waiter: finished event settles, drop warns and reconnects from last seq", async () => {
  const sources = [];
  class FakeEventSource {
    constructor(url) { this.url = url; this.listeners = {}; this.closed = false; sources.push(this); }
    addEventListener(kind, fn) { this.listeners[kind] = fn; }
    close() { this.closed = true; }
    emit(event) { this.listeners.task?.({ data: JSON.stringify(event) }); }
  }
  const warnings = [];
  const waiter = createChatTurnWaiter({
    repo: REPO, threadId: "chat-wait-1", turnId: "turn-wait-1", pollMs: 60000,
    EventSourceImpl: FakeEventSource,
    onStreamWarning: (msg) => warnings.push(msg),
    fetchTask: async () => ({ taskId: "chat-wait-1", chatTurn: { turnId: "turn-wait-1", state: "done", reply: "好了", executedCalls: [] } }),
  });
  waiter.open();
  assert.equal(sources.length, 1);
  sources[0].emit({ seq: 7, type: "turn.stage", data: { turnId: "turn-wait-1" } });
  assert.equal(waiter.lastSeq, 7);
  const waiting = waiter.wait({ kind: "queued_task", threadId: "chat-wait-1", turnId: "turn-wait-1" });
  sources[0].onerror();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /自动重连/);
  await new Promise((r) => setTimeout(r, 1150));
  assert.equal(sources.length, 2, "reconnects automatically");
  assert.match(sources[1].url, /after=7/, "reconnect replays from last applied seq");
  sources[1].emit({ seq: 8, type: "chat.turn.finished", data: { turnId: "turn-wait-1", state: "done", reply: "好了" } });
  const result = await waiting;
  assert.equal(result.reply, "好了");
  assert.equal(result.queuedTask, true);
  waiter.close();
});
