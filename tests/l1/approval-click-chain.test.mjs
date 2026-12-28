import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, getTaskRecord } from "../../src/workflow/task-store.mjs";
import { handleChat as handleChatEntry } from "../../src/orchestrator/entry.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
const handleChat = async (req, env, ...rest) => settleQueuedChat(env, await handleChatEntry(req, env, ...rest));
import { decideTaskApproval } from "../../src/orchestrator/approval-decision.mjs";
import { advanceChatTurn } from "../../src/orchestrator/chat-loop-runner.mjs";
import { createApprovalCardElement, createApprovalDecisionHandler } from "../../frontend/js/approval-card.mjs";
import { createWorkSummary, formatWorkSummaryText } from "../../frontend/js/task-panel.mjs";
import { api } from "../../frontend/js/api.mjs";
import { t } from "../../frontend/js/i18n.mjs";

// Approval click chain, end to end through the real frontend binding:
// trigger sentence pops the zero-model card, a DOM click on 批准执行
// drives api.approvalDecision (real HTTP shape) into the real server
// decision entry, Runner layer stubbed at the existing injection seam.
// Regression for 23:41: click -> silent nothing (error swallowed,
// consumed-decision failures returned non-2xx and were discarded).
const REPO = "tianxin1300/openmanus-v2";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access",
  capabilitySet: ["chat:send", "task:read", "task:create", "task:approve", "task:advance", "audit:append", "provider:invoke", "workspace:exec"] };
const SHA = "a".repeat(40);
const PATCH_SHA = "c".repeat(40);
const TRIGGER = '执行 workspace_exec 写批：在任务分支创建文件 docs/exec-loop-probe-20261227.md，内容一行 "exec loop probe 2026-12-27"，然后 git status';

class FakeEl {
  constructor(tag) {
    this.tagName = tag; this.children = []; this.dataset = {}; this.className = "";
    this._text = ""; this.disabled = false; this.hidden = false; this.open = false;
    this.listeners = {}; this.parentElement = null; this.attrs = {};
  }
  set textContent(v) { this._text = String(v ?? ""); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  append(...nodes) { for (const n of nodes) { n.parentElement = this; this.children.push(n); } }
  appendChild(n) { this.append(n); return n; }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  querySelector(sel) {
    const cls = sel.replace(/^\./, "");
    for (const c of this.children) {
      if (String(c.className).split(/\s+/).includes(cls)) return c;
      const hit = c.querySelector?.(sel);
      if (hit) return hit;
    }
    return null;
  }
  click() {
    if (this.disabled) return Promise.resolve();
    return Promise.all((this.listeners.click || []).map((fn) => fn({ preventDefault() {}, stopPropagation() {} })));
  }
}
globalThis.document = { createElement: (tag) => new FakeEl(tag) };
class FakeEventSource {
  static all = [];
  constructor(url) { this.url = url; this.listeners = {}; FakeEventSource.all.push(this); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  close() { this.closed = true; }
}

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
  return envRef.env;
}
function thread(id) {
  return {
    taskId: id, userId: USER.userId, repo: REPO, threadType: "chat", status: "CHAT", version: 1,
    ref: "main", parentTaskId: null, correlationId: "corr-" + id, rootThreadId: id, error: null, attachments: [],
    instruction: "chat", messages: [], steps: [], diff: [], branch: null, pr: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
}
const mcpResult = (payload) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
const deadProvider = (counter) => ({
  async complete() { counter.calls += 1; throw new Error("provider_down"); },
  async completeDetailed() { counter.calls += 1; throw new Error("provider_down"); },
});
async function popCard(env, task, turnId) {
  await createTaskRecord(env, task);
  const counter = { calls: 0 };
  const res = await handleChat(new Request("https://v2.example.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: TRIGGER, repo: REPO, threadId: task.taskId, turnId }),
  }), env, USER, {
    provider: deadProvider(counter),
    listSpecs: async () => { throw new Error("mcp_mount_down"); },
    callTool: async (_e, name) => {
      if (name === "get_file") throw new Error("github_read_failed_http_404");
      throw new Error("must_not_call_before_approval:" + name);
    },
    executeWorkspace: async () => { throw new Error("must_not_execute_before_approval"); },
  });
  const body = await res.json();
  assert.ok(body.approvalCard, "card pops");
  assert.equal(counter.calls, 0);
  return body;
}
// Wire the card exactly like app.mjs renderApprovalCard: resume the
// summary, POST via api.approvalDecision, resolve/settle on outcome.
// fetch is routed to the real server decision entry with the Runner
// and blob channel stubbed at their existing injection seams.
function wireCard({ env, task, card, turnId, decideOptions, replies }) {
  const summary = createWorkSummary({
    api: { taskEventsUrl: (id, repo, after = 0) => "/api/tasks/" + id + "/events?repo=" + repo + (after ? "&after=" + after : "") },
    getRepo: () => REPO, EventSourceImpl: FakeEventSource,
  });
  summary.track({ taskId: task.taskId, repo: REPO, status: "CHAT", chatTurnState: "awaiting_approval", turnId, instruction: TRIGGER }, { subscribe: false });
  const host = summary.createHost(task.taskId, turnId);
  const requests = [];
  const finals = [];
  globalThis.fetch = async (url, opts) => {
    requests.push({ url, opts });
    const req = new Request("https://v2.example.test" + url, opts);
    if (!String(url).includes("/approval-decision")) {
      const saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
      return Response.json(saved);
    }
    const res = await decideTaskApproval(task.taskId, req, new URL(req.url), env, USER, decideOptions);
    // Decision ack returns before execution; drive the chat alarm lane
    // the way the Durable Object alarm does in production.
    const ack = await res.clone().json().catch(() => ({}));
    if (ack.decision === "approve" && ack.chatTurnState === "executing") {
      setTimeout(async () => {
        for (let i = 0; i < 6; i += 1) {
          const saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
          if (!saved?.chatTurn || !["executing", "planning", "model_turn", "tool_call", "verifying", "queued"].includes(saved.chatTurn.state)) break;
          await advanceChatTurn(env, saved, { force: true });
        }
      }, 0);
    }
    return res;
  };
  // The exact handler factory app.mjs wires into the card.
  const el = createApprovalCardElement({ card, onDecision: createApprovalDecisionHandler({
    card, taskId: task.taskId, targetRepo: REPO, api, workSummary: summary,
    isCurrent: () => true, getTurnId: () => turnId,
    onResolved: (res) => { finals.push(res); if (res.reply) replies.push(res.reply); },
  }) });
  return { el, summary, host, requests, finals };
}
const approveBtnOf = (el) => el.querySelector(".approve");
const rejectBtnOf = (el) => el.querySelector(".reject");

test("DOM click approve: button feedback, summary ticking, Runner executes, branch+SHA reported", async () => {
  const env = makeEnv();
  const task = thread("chat-33333333-3333-4333-8333-333333333333");
  const turnId = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
  const body = await popCard(env, task, turnId);
  const counter = { calls: 0 };
  const executed = [];
  let releaseRunner;
  const runnerGate = new Promise((r) => { releaseRunner = r; });
  const replies = [];
  const { el, summary, requests } = wireCard({
    env, task, card: body.approvalCard, turnId, replies,
    decideOptions: {
      provider: deadProvider(counter),
      ensureWriteBranch: async (input) => ({ branch: input.branch, headSha: SHA, created: true }),
      callTool: async (_e, name, args) => {
        if (name === "blob_upload_start") return mcpResult({ upload_id: "blob-1" });
        if (name === "blob_upload_append") return mcpResult({ received_size: args.chunk.length });
        if (name === "blob_upload_finalize") return mcpResult({ upload_id: args.upload_id, sha: PATCH_SHA, size_bytes: 1, idempotent: false });
        throw new Error("unexpected_tool:" + name);
      },
      executeWorkspace: async (input) => {
        executed.push(input);
        await runnerGate;
        return { ok: true, status: "completed", logs: ["done"], after_sha: SHA, run_url: "https://example.test/run/9" };
      },
    },
  });
  const btn = approveBtnOf(el);
  assert.ok(btn, "approve button rendered");
  const clickPromise = btn.click();
  // Immediate feedback while Runner is still running.
  assert.equal(btn.disabled, true);
  assert.equal(btn.textContent, t("approvalApproving"));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(requests.length, 1, "decision request actually sent");
  assert.match(requests[0].url, /\/approval-decision\?repo=/);
  assert.deepEqual(JSON.parse(requests[0].opts.body), { actionId: body.approvalCard.actionId, decision: "approve" }, "pendingAction id aligned");
  const state = summary.state(task.taskId, turnId);
  assert.equal(state.chatTurnState, "executing", "summary resumed on click");
  assert.match(formatWorkSummaryText(state).label, /正在工作/, "summary row ticking during execution");
  assert.ok(FakeEventSource.all.length >= 1, "event stream pre-opened before POST");
  assert.equal(el.dataset.status, "approved", "card collapses on decision ack, before execution finishes");
  for (let i = 0; i < 50 && !executed.length; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(executed.length, 1, "alarm lane started execution");
  releaseRunner();
  await clickPromise;
  assert.equal(counter.calls, 0, "zero model calls through approval");
  assert.equal(executed.length, 1);
  assert.match(executed[0].task.branch, /^code\/task-/, "executed on auto task branch, never main");
  assert.equal(el.dataset.status, "approved");
  assert.equal(el.querySelector(".approval-card-actions"), null, "actions removed after approval");
  assert.equal(replies.length, 1);
  assert.match(replies[0], /code\/task-/, "report names the branch");
  assert.ok(replies[0].includes(SHA), "report carries commit SHA");
  const saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(saved.pendingAction, null, "pending cleared after execution");
});

test("DOM click reject: card resolves, pending cleared, human reply", async () => {
  const env = makeEnv();
  const task = thread("chat-44444444-4444-4444-8444-444444444444");
  const turnId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
  const body = await popCard(env, task, turnId);
  const replies = [];
  const { el, requests } = wireCard({
    env, task, card: body.approvalCard, turnId, replies,
    decideOptions: { provider: deadProvider({ calls: 0 }), executeWorkspace: async () => { throw new Error("must_not_execute"); } },
  });
  await rejectBtnOf(el).click();
  assert.equal(requests.length, 1);
  assert.deepEqual(JSON.parse(requests[0].opts.body), { actionId: body.approvalCard.actionId, decision: "reject" });
  assert.equal(el.dataset.status, "rejected");
  assert.equal(el.querySelector(".approval-card-actions"), null);
  assert.match(replies[0], /没做/); assert.match(replies[0], /仓库有没有被改动：没有/);
  const saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(saved.pendingAction, null);
});

test("blocked-before-execution failure is visible on the card, pending preserved, retry succeeds", async () => {
  const env = makeEnv();
  const task = thread("chat-55555555-5555-4555-8555-555555555555");
  const turnId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
  const body = await popCard(env, task, turnId);
  const replies = [];
  let blobDown = true;
  const { el, finals } = wireCard({
    env, task, card: body.approvalCard, turnId, replies,
    decideOptions: {
      provider: deadProvider({ calls: 0 }),
      ensureWriteBranch: async (input) => ({ branch: input.branch, headSha: SHA, created: true }),
      callTool: async (_e, name, args) => {
        if (blobDown) throw new Error("blob_channel_down");
        if (name === "blob_upload_start") return mcpResult({ upload_id: "blob-2" });
        if (name === "blob_upload_append") return mcpResult({ received_size: args.chunk.length });
        if (name === "blob_upload_finalize") return mcpResult({ upload_id: args.upload_id, sha: PATCH_SHA, size_bytes: 1, idempotent: false });
        throw new Error("unexpected_tool:" + name);
      },
      executeWorkspace: async () => ({ ok: true, status: "completed", logs: ["done"], after_sha: SHA, run_url: "https://example.test/run/10" }),
    },
  });
  const btn = approveBtnOf(el);
  await btn.click();
  // Ack collapses the card; the retryable failure returns the same
  // pending card through onResolved instead of a silent dead card.
  assert.equal(el.dataset.status, "approved", "card collapsed on ack");
  const returned = finals.at(-1);
  assert.equal(returned?.approvalCard?.status, "pending", "same card returned for retry: " + JSON.stringify({kind:returned.kind,state:returned.state,chatTurnState:returned.chatTurnState,resumed:returned.resumed,reply:returned.reply,taskState:returned.task?.chatTurn?.state}));
  assert.equal(returned.approvalCard.actionId, body.approvalCard.actionId);
  let saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(saved.pendingAction?.actionId, body.approvalCard.actionId, "same pendingAction preserved for retry");
  blobDown = false;
  const retry = wireCard({ env, task, card: returned.approvalCard, turnId, replies, decideOptions: {
    provider: deadProvider({ calls: 0 }),
    ensureWriteBranch: async (input) => ({ branch: input.branch, headSha: SHA, created: true }),
    callTool: async (_e, name, args) => {
      if (name === "blob_upload_start") return mcpResult({ upload_id: "blob-2" });
      if (name === "blob_upload_append") return mcpResult({ received_size: args.chunk.length });
      if (name === "blob_upload_finalize") return mcpResult({ upload_id: args.upload_id, sha: PATCH_SHA, size_bytes: 1, idempotent: false });
      throw new Error("unexpected_tool:" + name);
    },
    executeWorkspace: async () => ({ ok: true, status: "completed", logs: ["done"], after_sha: SHA, run_url: "https://example.test/run/10" }),
  } });
  await approveBtnOf(retry.el).click();
  assert.equal(retry.el.dataset.status, "approved", "retry with same card succeeds");
  assert.match(replies.at(-1), /code\/task-/);
  saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(saved.pendingAction, null);
});

test("question mark while approval pending: waiting reply only, no model, card intact", async () => {
  const env = makeEnv();
  const task = thread("chat-66666666-6666-4666-8666-666666666666");
  const turnId = "ffffffff-ffff-4fff-8fff-fffffffffff1";
  const body = await popCard(env, task, turnId);
  const counter = { calls: 0 };
  const res = await handleChat(new Request("https://v2.example.test/api/chat", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "？", repo: REPO, threadId: task.taskId, turnId: "ffffffff-ffff-4fff-8fff-fffffffffff2" }),
  }), env, USER, {
    provider: deadProvider(counter),
    listSpecs: async () => { throw new Error("must_not_mount_tools"); },
    callTool: async () => { throw new Error("must_not_call_tool"); },
    executeWorkspace: async () => { throw new Error("must_not_execute"); },
  });
  const q = await res.json();
  assert.equal(counter.calls, 0, "no model call while awaiting approval");
  assert.match(q.reply, /等你批准/);
  assert.doesNotMatch(q.reply, /服务端拦截|write_file/);
  assert.equal(q.pendingAction?.actionId, body.approvalCard.actionId, "original card preserved");
  const saved = await getTaskRecord(env, USER.userId, REPO, task.taskId);
  assert.equal(saved.pendingAction?.actionId, body.approvalCard.actionId);
});
