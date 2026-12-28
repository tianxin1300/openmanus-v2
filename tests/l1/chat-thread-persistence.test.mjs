import test from "node:test";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
import assert from "node:assert/strict";
import worker from "../../src/index.mjs";
import { TaskRecord } from "../../src/workflow/task-record.mjs";
import { AuditRecord } from "../../src/audit/audit-record.mjs";
import { createTaskRecord, summarizeTask } from "../../src/workflow/task-store.mjs";
import { restoreTaskThread, isChatThread } from "../../frontend/js/task-actions.mjs";

const b64url = (value) =>
  Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

async function makeAccessFixture(serviceName = null) {
  const keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  jwk.kid = "kid-chat-1";
  const aud = "aud-chat";
  const issuer = "https://team.cloudflareaccess.com";
  const now = Math.floor(Date.now() / 1000);
  const header = b64url({ alg: "RS256", typ: "JWT", kid: "kid-chat-1" });
  const identity = serviceName ? { common_name: serviceName } : { sub: "user-1", email: "dev@example.com" };
  const payload = b64url({ ...identity, aud, iss: issuer, iat: now, exp: now + 300 });
  const signingInput = header + "." + payload;
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(signingInput))).toString("base64url");
  return { jwt: signingInput + "." + sig, jwks: { keys: [jwk] }, issuer, aud };
}

class FakeStorage {
  constructor() { this.map = new Map(); this.alarm = null; }
  async get(k) { return this.map.has(k) ? structuredClone(this.map.get(k)) : undefined; }
  async put(k, v) { this.map.set(k, structuredClone(v)); }
  async setAlarm(t) { this.alarm = t; }
  async delete(k) { this.map.delete(k); }
  async deleteAlarm() { this.alarm = null; }
}

class FakeNamespace {
  constructor(Factory) { this.Factory = Factory; this.objects = new Map(); }
  idFromName(name) { return name; }
  get(name) {
    if (!this.objects.has(name)) {
      const storage = new FakeStorage();
      const instance = new this.Factory({ storage }, {});
      this.objects.set(name, { storage, instance });
    }
    const { instance } = this.objects.get(name);
    return { fetch: (input, init) => instance.fetch(new Request(input, init)) };
  }
}

function makeEnv(access) {
  const mcpCalls = [];
  const tasks = new FakeNamespace(TaskRecord);
  const audit = new FakeNamespace(AuditRecord);
  return {
    env: {
      ...githubAppTestBindings(["tianxin1300/openmanus-v2"]),
      PROVIDER: "groq",
      GROQ_API_KEY: "test-groq-key",
      AUTH_ALLOWED_REPOS: "tianxin1300/openmanus-v2",
      CF_ACCESS_TEAM_DOMAIN: access.issuer,
      CF_ACCESS_AUD: access.aud,
      TASKS: tasks,
      AUDIT: audit,
      MCP_DISPATCH_TOKEN: "test-mcp-token", MY_GITHUB_MCP: { fetch: async (req) => { const b = await req.json().catch(() => ({})); mcpCalls.push(b.method || req.url); return Response.json({ jsonrpc: "2.0", id: b.id ?? 1, result: b.method === "tools/list" ? { tools: [{ name: "get_pr", description: "Read PR", inputSchema: { type: "object" } }] } : { ok: true } }); } },
    },
    tasks,
    mcpCalls,
  };
}

function mockFetch(access, modelHandler) {
  const orig = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const u = typeof input === "string" ? input : input.url;
    if (u.startsWith(access.issuer + "/cdn-cgi/access/certs")) return Response.json(access.jwks);
    if (u.startsWith("https://api.groq.com/")) {
      const payload = JSON.parse(init.body || "{}");
      const text = modelHandler(payload);
      return Response.json({ choices: [{ message: { content: text } }] });
    }
    throw new Error("unexpected_fetch:" + u);
  };
  return () => { globalThis.fetch = orig; };
}

test("chat and clarify threads persist in TaskRecord without branch, PR, taskId, or alarm", async () => {
  const access = await makeAccessFixture();
  const { env, tasks, mcpCalls } = makeEnv(access);
  const repo = "tianxin1300/openmanus-v2";
  const seenPrompts = [];
  let call = 0;
  const restore = mockFetch(access, (payload) => {
    seenPrompts.push(payload.messages);
    call += 1;
    if (call === 1) return "这里解释状态机。";
    if (call === 2) return "你希望我继续解释状态机，还是把讨论落实到具体文件？";
    return JSON.stringify({ steps: [{ id: "apply-doc", title: "按讨论更新文档" }] });
  });
  try {
    // Turn 1: plain chat persists with threadId (taskId stays undefined)
    const r1 = await worker.fetch(new Request("https://v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt },
      body: JSON.stringify({ message: "解释一下状态机", repo, conversationId: "chat-00000000-0000-4000-8000-000000000412", threadId: "chat-00000000-0000-4000-8000-000000000412", turnId: "00000000-0000-4000-8000-000000000411" }),
    }), env);
    const t1 = await r1.clone().text(); assert.equal(r1.status, 200, t1);
    const d1 = await r1.json();
    assert.equal(d1.kind, "chat");
    assert.equal(d1.taskId, undefined);
    assert.ok(d1.threadId?.startsWith("chat-"));
    assert.equal(d1.threadStatus, "CHAT");
    assert.deepEqual(mcpCalls, [], "ordinary chat mounts no tools (invariant 9)");
    assert.equal(tasks.objects.get(`user-1\u0000${repo}\u0000${d1.threadId}`)?.storage.alarm, null);

    // Turn 2: follow-up appends to same threadId with prior history
    const r2 = await worker.fetch(new Request("https://v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt },
      body: JSON.stringify({ message: "再详细一点", repo, threadId: d1.threadId, conversationId: d1.threadId, turnId: "00000000-0000-4000-8000-000000000412" }),
    }), env);
    assert.equal(r2.status, 200);
    const d2 = await r2.json();
    assert.equal(d2.kind, "chat");
    assert.equal(d2.taskId, undefined);
    assert.equal(d2.threadId, d1.threadId);
    assert.match(d2.reply, /状态机/);

    const readRes = await worker.fetch(new Request(`https://v2.example/api/tasks/${d1.threadId}?repo=${encodeURIComponent(repo)}`, {
      headers: { "Cf-Access-Jwt-Assertion": access.jwt },
    }), env);
    const threadDoc = await readRes.json();
    assert.equal(threadDoc.messages.length, 4);
    assert.equal(threadDoc.branch, null);
    assert.equal(threadDoc.pr, null);
    assert.deepEqual(threadDoc.diff, []);

    // Turn 3: explicit startTask upgrade carries full conversation context
    const { startTask } = await import("../../src/orchestrator/entry.mjs");
    const { getProvider } = await import("../../src/providers/index.mjs");
    const r3 = await startTask(
      "就按刚才说的更新 docs/state.md",
      repo,
      env,
      { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" },
      getProvider(env),
      { priorThread: threadDoc, conversationThread: threadDoc }
    );
    assert.equal(r3.status, 202);
    const d3 = await r3.json();
    assert.equal(d3.kind, "work");
    assert.ok(d3.taskId);
    assert.equal(d3.upgradedFromThreadId, d1.threadId);
    assert.match(seenPrompts[2][1].content, /Prior conversation context:/);
    assert.match(seenPrompts[2][1].content, /解释一下状态机/);

    const listAfter = await (await worker.fetch(new Request(`https://v2.example/api/tasks?repo=${encodeURIComponent(repo)}`, {
      headers: { "Cf-Access-Jwt-Assertion": access.jwt },
    }), env)).json();
    assert.equal(listAfter.tasks.length, 1);
    assert.equal(listAfter.tasks[0].taskId, d3.taskId);
    assert.equal(listAfter.tasks[0].threadType, "work");
  } finally {
    restore();
  }
});

test("unconnected GitHub App still allows persisted thread list and single-thread reads", async () => {
  const access = await makeAccessFixture();
  const { env } = makeEnv(access);
  const restore = mockFetch(access, () => { throw new Error("unexpected_fetch"); });
  const repo = "tianxin1300/openmanus-v2";
  env.CONNECTIONS = {
    idFromName: (name) => name,
    get: () => ({ fetch: async () => Response.json(null) }),
  };
  await createTaskRecord(env, {
    taskId: "chat-existing",
    userId: "user-1",
    repo,
    correlationId: "corr-existing",
    status: "CHAT",
    threadType: "chat",
    instruction: "已有线程",
    messages: [{ role: "user", content: "已有线程" }, { role: "assistant", content: "保留的回复" }],
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:01:00.000Z",
  });
  const headers = { "Cf-Access-Jwt-Assertion": access.jwt };
  const list = await worker.fetch(new Request(`https://v2.example/api/tasks?repo=${encodeURIComponent(repo)}`, { headers }), env);
  assert.equal(list.status, 200);
  const listed = await list.json();
  assert.equal(listed.tasks.length, 1);
  assert.equal(listed.tasks[0].taskId, "chat-existing");

  const allThreads = await worker.fetch(new Request("https://v2.example/api/tasks", { headers }), env);
  assert.equal(allThreads.status, 200);
  assert.equal((await allThreads.json()).tasks[0].taskId, "chat-existing");
  const session = await worker.fetch(new Request("https://v2.example/api/session", { headers }), env);
  assert.equal(session.status, 200);
  assert.deepEqual((await session.json()).allowedRepos, [repo]);

  const single = await worker.fetch(new Request(`https://v2.example/api/tasks/chat-existing?repo=${encodeURIComponent(repo)}`, { headers }), env);
  assert.equal(single.status, 200);
  const thread = await single.json();
  assert.equal(thread.taskId, "chat-existing");
  assert.equal(thread.messages.length, 2);

  const plugins = await worker.fetch(new Request(`https://v2.example/api/tasks/chat-existing/plugins?repo=${encodeURIComponent(repo)}`, { headers }), env);
  assert.equal(plugins.status, 403);
  const repoFiles = await worker.fetch(new Request(`https://v2.example/api/repo/files?repo=${encodeURIComponent(repo)}`, { headers }), env);
  assert.equal(repoFiles.status, 403);
  restore();
});

test("service Access identity can only read allowlisted thread index summaries", async () => {
  const access = await makeAccessFixture("postdeploy-smoke");
  const { env } = makeEnv(access);
  const repo = "tianxin1300/openmanus-v2";
  const serviceUserId = "service:postdeploy-smoke";
  await createTaskRecord(env, {
    taskId: "service-index-thread",
    userId: serviceUserId,
    repo,
    correlationId: "corr-service-index",
    status: "CHAT",
    threadType: "chat",
    instruction: "服务身份只能看到摘要",
    messages: [{ role: "user", content: "不可读取的线程正文" }],
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:01:00.000Z",
  });
  const restore = mockFetch(access, () => { throw new Error("unexpected_provider_call"); });
  try {
    const headers = { "Cf-Access-Jwt-Assertion": access.jwt };
    const session = await worker.fetch(new Request("https://v2.example/api/session", { headers }), env);
  assert.equal(session.status, 200);

  const list = await worker.fetch(new Request(`https://v2.example/api/tasks?repo=${encodeURIComponent(repo)}`, { headers }), env);
  assert.equal(list.status, 200);
  const index = await list.json();
  assert.equal(index.tasks.length, 1);
  assert.equal(index.tasks[0].taskId, "service-index-thread");
  assert.equal(Object.hasOwn(index.tasks[0], "messages"), false);
  assert.equal(JSON.stringify(index).includes("不可读取的线程正文"), false);

  const unscopedList = await worker.fetch(new Request("https://v2.example/api/tasks", { headers }), env);
  assert.equal(unscopedList.status, 403);
  const otherRepo = await worker.fetch(new Request("https://v2.example/api/tasks?repo=tianxin1300/other-repo", { headers }), env);
  assert.equal(otherRepo.status, 403);
  const single = await worker.fetch(new Request(`https://v2.example/api/tasks/service-index-thread?repo=${encodeURIComponent(repo)}`, { headers }), env);
  assert.equal(single.status, 403);
  const update = await worker.fetch(new Request(`https://v2.example/api/tasks/service-index-thread?repo=${encodeURIComponent(repo)}`, {
    method: "PATCH", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ pinned: true }),
  }), env);
  assert.equal(update.status, 403);
  const chat = await worker.fetch(new Request("https://v2.example/api/chat", {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ message: "不允许写入" }),
  }), env);
  assert.equal(chat.status, 403);
    const repoFiles = await worker.fetch(new Request(`https://v2.example/api/repo/files?repo=${encodeURIComponent(repo)}`, { headers }), env);
    assert.equal(repoFiles.status, 403);
  } finally {
    restore();
  }
});

test("summarizeTask and restoreTaskThread keep chat threads clean with zero diff fetch", () => {
  const chatTask = {
    taskId: "chat-abc",
    threadType: "chat",
    repo: "tianxin1300/openmanus-v2",
    status: "CHAT",
    instruction: "聊聊架构",
    messages: [
      { role: "user", content: "聊聊架构" },
      { role: "assistant", content: "可以，先看模块划分。", modelUsed: { provider: "groq", model: "m1" } },
    ],
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:01:00.000Z",
  };
  assert.equal(isChatThread(chatTask), true);
  assert.equal(summarizeTask(chatTask).threadType, "chat");
  const added = [];
  let diffCalled = false;
  restoreTaskThread({
    task: chatTask,
    notifiedStates: new Set(),
    addMessage: (role, content, meta) => added.push({ role, content, meta }),
    api: { diff: async () => { diffCalled = true; return { diff: [] }; } },
  });
  assert.equal(diffCalled, false);
  assert.equal(added.length, 2);
  assert.equal(added[1].meta.modelUsed.model, "m1");
});

test("provider HTTP failure returns a human reply and retains the prewritten user turn plus failed state", async () => {
  const access = await makeAccessFixture();
  const { env, tasks } = makeEnv(access);
  const repo = "tianxin1300/openmanus-v2";
  const conversationId = "chat-12345678-1234-4123-8123-123456789abc";
  const turnId = "12345678-1234-4123-8123-123456789abc";
  const originalFetch = globalThis.fetch;
  const objectKey = ["user-1", repo, conversationId].join(String.fromCharCode(0));
  let userWasPersistedBeforeProviderCall = false;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith(access.issuer + "/cdn-cgi/access/certs")) return Response.json(access.jwks);
    if (url.startsWith("https://api.groq.com/")) {
      const record = tasks.objects.get(objectKey)?.storage.map.get("task");
      userWasPersistedBeforeProviderCall = Boolean(record?.messages?.some((item) => item.role === "user" && item.turnId === turnId));
      return new Response("provider denied", { status: 401 });
    }
    throw new Error("unexpected_fetch:" + url);
  };
  try {
    const response = await worker.fetch(new Request("https://v2.example/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt },
      body: JSON.stringify({ message: "只回复诊断文本", repo, conversationId, threadId: conversationId, turnId }),
    }), env);
    const responseBody = await response.text();
    console.log("CHAT_DIAGNOSTIC", response.status, responseBody);
    assert.equal(response.status, 200, responseBody);
    // Single humanize boundary in chat-turn: reply and persisted copy are
    // the same human sentence; provider_http_401 stays in error/logs only.
    const failure = JSON.parse(responseBody);
    assert.equal(failure.error, "provider_http_401");
    assert.match(failure.reply, /模型服务暂时不可用/);
    assert.match(failure.reply, /已尝试 1 次/);
    assert.equal(failure.reply.includes("provider_"), false);
    assert.equal(failure.message, failure.reply);
    assert.equal(userWasPersistedBeforeProviderCall, true);
    const record = tasks.objects.get(objectKey)?.storage.map.get("task");
    assert.equal(record.messages.filter((item) => item.turnId === turnId && item.role === "user").length, 1);
    assert.equal(record.messages.find((item) => item.turnId === turnId && item.role === "user")?.deliveryState, "pending");
    assert.equal(record.messages.find((item) => item.turnId === turnId && item.role === "assistant")?.deliveryState, "failed");
    assert.equal(record.chatTurn.state, "failed");
    assert.equal(record.messages.find((item) => item.turnId === turnId && item.role === "assistant")?.content, failure.reply);
  } finally { globalThis.fetch = originalFetch; }
});
