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


test("real entry: stop then send continue replies normally, no machine code surfaces", async () => {
  const access = await makeAccessFixture();
  const { env } = makeEnv(access);
  const repo = "tianxin1300/openmanus-v2";
  const conversationId = "chat-22222222-2222-4222-8222-222222222222";
  const turn1 = "11111111-1111-4111-8111-111111111111";
  const turn2 = "33333333-3333-4333-8333-333333333333";
  const restore = mockFetch(access, () => "好的，继续。");
  const headers = { "content-type": "application/json", "Cf-Access-Jwt-Assertion": access.jwt };
  const post = (path, body) => worker.fetch(new Request("https://v2.example" + path, { method: "POST", headers, body: JSON.stringify(body) }), env);
  try {
    const r1 = await post("/api/chat", { message: "开始任务", repo, conversationId, threadId: conversationId, turnId: turn1 });
    assert.equal(r1.status, 200, await r1.clone().text());
    const cancel = await post(`/api/tasks/${conversationId}/cancel?repo=${encodeURIComponent(repo)}`, {});
    assert.equal(cancel.status, 200, await cancel.clone().text());
    assert.equal((await cancel.json()).status, "CANCELLED");
    // Same cancelled turn resend is refused with a human message, never the machine code.
    const replay = await post("/api/chat", { message: "继续", repo, conversationId, threadId: conversationId, turnId: turn1 });
    const replayText = await replay.text();
    assert.ok(!replayText.includes("task_cancelled"), replayText);
    assert.ok(!replayText.includes("task_update_conflict"), replayText);
    // New turn after stop must reply normally.
    const r2 = await post("/api/chat", { message: "继续", repo, conversationId, threadId: conversationId, turnId: turn2 });
    const t2 = await r2.clone().text();
    assert.equal(r2.status, 200, t2);
    const d2 = await r2.json();
    assert.match(d2.reply, /继续/);
    const read = await worker.fetch(new Request(`https://v2.example/api/tasks/${conversationId}?repo=${encodeURIComponent(repo)}`, { headers }), env);
    const doc = await read.json();
    assert.equal(doc.status, "CHAT");
    assert.equal(doc.cancelledTurnId, turn1);
    assert.equal(doc.lastTurnId, turn2);
    const seqs = doc.messages.map((m) => m.seq);
    assert.ok(seqs.every((s) => Number.isFinite(s)), JSON.stringify(doc.messages));
    assert.deepEqual([...seqs].sort((a, b) => a - b), seqs);
    assert.ok(doc.messages.every((m) => m.at), "every message carries its real timestamp");
  } finally { restore(); }
});

test("assignMessageSeq anchors late old-turn messages to their turn, not the bottom", async () => {
  const { assignMessageSeq } = await import("../../src/workflow/task-record.mjs");
  const out = assignMessageSeq([
    { role: "user", content: "u1", turnId: "t1", seq: 1 },
    { role: "user", content: "u2", turnId: "t2", seq: 3 },
    { role: "assistant", content: "a2", turnId: "t2", seq: 3.5 },
    { role: "assistant", content: "late a1", turnId: "t1" },
  ]);
  assert.equal(out[3].seq, 1.5);
  const sorted = [...out].sort((a, b) => a.seq - b.seq).map((m) => m.content);
  assert.deepEqual(sorted, ["u1", "late a1", "u2", "a2"]);
});

test("rotationFor only reports a real preferred-model switch", async () => {
  const { rotationFor } = await import("../../src/shared/turn-budget.mjs");
  assert.equal(rotationFor([{ model: "a", outcome: "ok" }, { model: "b", outcome: "500" }, { model: "c", outcome: "ok" }], "a"), null);
  assert.equal(rotationFor([{ model: "a", outcome: "500" }, { model: "b", outcome: "ok" }], "b"), null);
  assert.equal(rotationFor([{ model: "a", outcome: "500" }, { model: "a", outcome: "ok" }], "a"), null);
  assert.deepEqual(rotationFor([{ model: "a", outcome: "429" }, { model: "b", outcome: "ok" }], "a"),
    { from: "a", to: "b", reason: "所选模型触发限流" });
});
