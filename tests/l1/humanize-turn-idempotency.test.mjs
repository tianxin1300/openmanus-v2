import test from "node:test";
import assert from "node:assert/strict";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, getTaskRecord } from "../../src/workflow/task-store.mjs";
import { handleChatTurn } from "../../src/orchestrator/chat-turn.mjs";
import { handleChat as handleChatEntry } from "../../src/orchestrator/entry.mjs";
import { settleQueuedChat } from "../helpers/queued-chat.mjs";
const handleChat = async (req, env, ...rest) => settleQueuedChat(env, await handleChatEntry(req, env, ...rest));
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";
import { clearProviderNegativeCache } from "../../src/providers/router.mjs";
import { dedupeMessages, upsertMessageElement, setQueuedStatus, clearQueuedStatus } from "../../frontend/js/messages.mjs";
import { createAssistantStream } from "../../frontend/js/assistant-stream.mjs";
import { fallbackErrorMessage, withConversation } from "../../frontend/js/api.mjs";

const REPO = "org-a/repo-a";
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access", email: "owner@example.com" };
const CHAT_ID = "chat-00000000-0000-4000-8000-000000000501";
const TURN_ID = "00000000-0000-4000-8000-000000000501";

function makeStorage() {
  const values = new Map();
  return {
    async get(k) { return values.has(k) ? structuredClone(values.get(k)) : undefined; },
    async put(k, v) { values.set(k, structuredClone(v)); },
    async delete(k) { return values.delete(k); },
    async setAlarm() {}, async deleteAlarm() {},
  };
}
function makeEnv(extra = {}) {
  clearProviderNegativeCache();
  const env = {
    ...githubAppTestBindings([REPO]),
    PROVIDER: "groq", GROQ_KEYS: "k-groq", OPENROUTER_KEYS: "k-or",
    MCP_DISPATCH_TOKEN: "test-token",
    MY_GITHUB_MCP: {
      fetch: async (req) => {
        const b = await req.json().catch(() => ({}));
        return Response.json({ jsonrpc: "2.0", id: b.id ?? 1, result: b.method === "tools/list"
          ? { tools: [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object" } }] }
          : { ok: true } });
      },
    },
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
const chatRequest = (body) => new Request("https://v2.example.com/api/chat", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
async function withFetch(handler, run) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try { return await run(); } finally { globalThis.fetch = original; }
}

test("provider all unavailable: reply and persisted copy are the same human sentence with retry count", async () => {
  const env = makeEnv();
  let modelCalls = 0;
  const response = await withFetch(async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("api.groq.com") || url.includes("openrouter.ai")) { modelCalls += 1; return new Response("down", { status: 503 }); }
    throw new Error("unexpected_fetch:" + url);
  }, () => handleChatTurn(chatRequest({ message: "你好", repo: REPO, conversationId: CHAT_ID, threadId: CHAT_ID, turnId: TURN_ID }), env, USER));
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.error, "provider_all_unavailable");
  assert.match(body.reply, /模型服务暂时不可用/);
  assert.match(body.reply, /已尝试 \d+ 次/);
  assert.match(body.reply, /建议稍后再发/);
  assert.equal(body.reply.includes("provider_"), false);
  assert.ok(modelCalls >= 2);
  const record = await getTaskRecord(env, USER.userId, REPO, CHAT_ID);
  const assistants = record.messages.filter((m) => m.turnId === TURN_ID && m.role === "assistant");
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0].content, body.reply);
  assert.equal(record.messages.filter((m) => m.turnId === TURN_ID && m.role === "user").length, 1);
  assert.equal(record.chatTurn.state, "failed");
});

test("humanize: attemptCount=0 invents no retry count; Chinese-wrapped raw codes never pass through", () => {
  const zero = humanizeToolError(Object.assign(new Error("provider_all_unavailable:groq=503"), { code: "provider_all_unavailable", attemptCount: 0 }));
  assert.equal(zero.humanMessage.includes("已尝试"), false);
  const wrapped = humanizeToolError("模型挂了 provider_all_unavailable:groq=503 请重试");
  assert.equal(wrapped.humanMessage.includes("provider_"), false);
  assert.match(wrapped.humanMessage, /模型服务暂时不可用/);
});

test("report round provider failure still returns the executed tool result", async () => {
  const env = makeEnv();
  let round = 0;
  const res = await handleChat(chatRequest({ message: "查一下 PR #94 状态", repo: REPO, turnId: TURN_ID }), env, USER, {
    listSpecs: async () => [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object" } }],
    callTool: async () => ({ content: [{ type: "text", text: JSON.stringify({ number: 94, state: "closed", merged: true }) }] }),
    provider: {
      provider: "stub", model: "s1", lastUsed: { provider: "stub", model: "s1" },
      async completeDetailed() {
        round += 1;
        if (round === 1) return { text: "", tool_calls: [{ id: "tc-94", name: "get_pr", arguments: { repo: REPO, pr_number: 94 } }] };
        throw Object.assign(new Error("provider_all_unavailable:groq=503"), { code: "provider_all_unavailable", attemptCount: 2, detail: "groq=503" });
      },
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.reply, /已真实执行：PR #94/);
  assert.match(body.reply, /模型服务暂时不可用/);
  assert.equal(body.reply.includes("provider_"), false);
  assert.equal(body.toolCalls.filter((c) => c.ok).length, 1);
});

test("same turnId replay executes once: one user, one assistant, stored reply returned", async () => {
  const env = makeEnv();
  let modelCalls = 0;
  const send = () => withFetch(async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.includes("api.groq.com")) { modelCalls += 1; return Response.json({ choices: [{ message: { content: "好的，已经处理。" } }] }); }
    throw new Error("unexpected_fetch:" + url);
  }, () => handleChatTurn(chatRequest({ message: "你好", repo: REPO, conversationId: CHAT_ID, threadId: CHAT_ID, turnId: TURN_ID }), env, USER));
  const first = await (await send()).json();
  const second = await (await send()).json();
  assert.equal(first.reply, "好的，已经处理。");
  assert.equal(second.reply, first.reply);
  assert.equal(second.deduplicated, true);
  assert.equal(modelCalls, 1, "replay must not run the loop again");
  const record = await getTaskRecord(env, USER.userId, REPO, CHAT_ID);
  assert.equal(record.messages.filter((m) => m.turnId === TURN_ID && m.role === "user").length, 1);
  assert.equal(record.messages.filter((m) => m.turnId === TURN_ID && m.role === "assistant").length, 1);
});

test("missing/invalid turnId is a human 400; pending same turnId is 202 queued without running", async () => {
  const env = makeEnv();
  const missing = await handleChatTurn(chatRequest({ message: "你好", repo: REPO, conversationId: CHAT_ID, threadId: CHAT_ID }), env, USER);
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error, "turn_id_required");
  const invalid = await handleChatTurn(chatRequest({ message: "你好", repo: REPO, conversationId: CHAT_ID, threadId: CHAT_ID, turnId: "not-a-uuid" }), env, USER);
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, "turn_id_invalid");

  const now = new Date().toISOString();
  await createTaskRecord(env, {
    taskId: CHAT_ID, userId: USER.userId, repo: REPO, ref: "main", threadType: "chat", rootThreadId: CHAT_ID,
    status: "CHAT", version: 1, instruction: "你好",
    messages: [{ role: "user", content: "你好", at: now, turnId: TURN_ID, deliveryState: "pending" }],
    attachments: [], steps: [], diff: [], branch: null, pr: null, error: null,
    lastTurnId: TURN_ID, chatTurn: { turnId: TURN_ID, state: "queued", mode: "chat", steps: [] }, createdAt: now, updatedAt: now,
  });
  let modelCalls = 0;
  const queued = await withFetch(async () => { modelCalls += 1; throw new Error("must not call model"); },
    () => handleChatTurn(chatRequest({ message: "你好", repo: REPO, conversationId: CHAT_ID, threadId: CHAT_ID, turnId: TURN_ID }), env, USER));
  assert.equal(queued.status, 202);
  assert.equal((await queued.json()).kind, "queued");
  assert.equal(modelCalls, 0);
});

test("frontend: error copy never passes provider raw strings; missing turnId rejected client-side", async () => {
  assert.equal(fallbackErrorMessage({ error: "provider_all_unavailable", message: "provider_all_unavailable:groq=503" }, 502).includes("provider_"), false);
  assert.equal(fallbackErrorMessage({ error: "internal_error", message: "provider_http_503" }, 500).includes("provider_"), false);
  await assert.rejects(
    () => withConversation(REPO, null, { conversationId: CHAT_ID }, async () => ({})),
    (err) => err.code === "turn_id_required",
  );
});

function fakeEl(role, turnId, text = "") {
  const el = {
    dataset: { role, ...(turnId ? { turnId } : {}) }, textContent: text, className: "message " + role, parentElement: null,
    classList: { contains: (c) => el.className.split(" ").includes(c), add() {}, remove() {} },
    querySelector: () => null,
    setAttribute() {},
    remove() { const p = el.parentElement; if (p) { const i = p.children.indexOf(el); if (i >= 0) p.children.splice(i, 1); } },
    replaceWith(next) { const p = el.parentElement; const i = p.children.indexOf(el); p.children.splice(i, 1, next); next.parentElement = p; },
  };
  return el;
}
function fakeContainer() {
  return { children: [], scrollTop: 0, scrollHeight: 100,
    append(el) { el.parentElement = this; this.children.push(el); },
    querySelector: () => null };
}

test("queued flow DOM: one user, one queue status line, one assistant across the whole flow", () => {
  const container = fakeContainer();
  const create = (tag) => fakeEl(tag, "");
  // Optimistic user render, then a re-render of the same turn upserts.
  upsertMessageElement(container, fakeEl("user", TURN_ID, "你好"), { role: "user", turnId: TURN_ID });
  upsertMessageElement(container, fakeEl("user", TURN_ID, "你好"), { role: "user", turnId: TURN_ID });
  // Queued notice twice (local queue + server 202) stays one status line.
  setQueuedStatus(container, TURN_ID, undefined, create);
  setQueuedStatus(container, TURN_ID, undefined, create);
  assert.equal(container.children.filter((n) => n.dataset.role === "user").length, 1);
  assert.equal(container.children.filter((n) => n.dataset.queueTurnId === TURN_ID).length, 1);
  assert.equal(container.children.filter((n) => n.dataset.role === "assistant").length, 0);
  // Turn runs: status line clears, streaming bubble carries turnId, final
  // assistant upserts over the bubble instead of appending a second one.
  clearQueuedStatus(container, TURN_ID);
  const stream = createAssistantStream({ container, createElement: ({ role, meta }) => fakeEl(role, meta?.turnId || "") });
  stream.begin(TURN_ID);
  stream.append("好的");
  assert.equal(container.children.filter((n) => n.dataset.role === "assistant" && n.dataset.turnId === TURN_ID).length, 1);
  upsertMessageElement(container, fakeEl("assistant", TURN_ID, "好的，已经处理。"), { role: "assistant", turnId: TURN_ID });
  assert.equal(container.children.filter((n) => n.dataset.role === "user").length, 1);
  assert.equal(container.children.filter((n) => n.dataset.role === "assistant").length, 1);
  assert.equal(container.children.filter((n) => n.dataset.queueTurnId).length, 0);
});

test("restore dedupe: legacy key copies and adjacent same role+content collapse", () => {
  const deduped = dedupeMessages([
    { role: "user", content: "你好", turnId: TURN_ID },
    { role: "user", content: "你好", turnId: TURN_ID },
    { role: "assistant", content: "好的" },
    { role: "assistant", content: "好的" },
    { role: "user", content: "再见", at: "2026-01-01T00:00:00.000Z" },
    { role: "user", content: "再见", at: "2026-01-01T00:00:00.000Z" },
  ]);
  assert.deepEqual(deduped.map((m) => m.role + ":" + m.content), ["user:你好", "assistant:好的", "user:再见"]);
});
