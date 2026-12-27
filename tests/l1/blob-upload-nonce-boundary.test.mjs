import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { BlobUploadSession } from "../../integrations/my-github-mcp/blob-upload-session.mjs";
import mcpWorker from "../../integrations/my-github-mcp/worker.js";

class FakeStorage {
  constructor() { this.values = new Map(); this.alarm = null; }
  async get(key, options) {
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      throw new TypeError("storage.get options must be an object");
    }
    const value = this.values.get(key);
    if (value === undefined) return undefined;
    return value instanceof ArrayBuffer ? value.slice(0) : value;
  }
  async getAlarm() { return this.alarm; }
  async deleteAlarm() { this.alarm = null; }
  async put(key, value) { this.values.set(key, value instanceof ArrayBuffer ? value.slice(0) : value); }
  async delete(key) { this.values.delete(key); }
  async deleteAll() { this.values.clear(); }
  async setAlarm(value) { this.alarm = value; }
}
function makeSession() {
  const storage = new FakeStorage();
  return { upload: new BlobUploadSession({ storage }), storage };
}
async function withClock(fn) {
  const original = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try { return await fn({ now: () => now, advance: ms => { now += ms; } }); }
  finally { Date.now = original; }
}
const repo = "tianxin1300/openmanus-v2";
const owner = "user-1|installation-1|" + repo;

// Unit tests exercise the production DO class; only the namespace adapter is in-memory.
test("consumeNonce atomically accepts one concurrent use and isolates nonce instances", async () => {
  await withClock(async clock => {
    const sameNonce = makeSession();
    const expires_at = clock.now() + 5000;
    const results = await Promise.all(Array.from({ length: 12 }, () => sameNonce.upload.consumeNonce({ expires_at })));
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(results.filter(result => result.error === "signed_nonce_replayed").length, 11);
    assert.equal(sameNonce.storage.alarm, expires_at + 2000, "nonce cleanup Alarm must be scheduled at exp + 2000 ms");
    // The Worker maps each distinct nonce hash to a distinct Durable Object id.
    const anotherNonce = makeSession();
    assert.deepEqual(await anotherNonce.upload.consumeNonce({ expires_at }), { ok: true });
  });
});

test("Alarm scheduling preserves the earliest deadline in either operation order", async () => {
  await withClock(async clock => {
    // A nonce deadline earlier than the session expiry survives later session writes.
    const nonceFirst = makeSession();
    const nonceExpiresAt = clock.now() + 5000;
    const nonceAlarm = nonceExpiresAt + 2000;
    assert.deepEqual(await nonceFirst.upload.consumeNonce({ expires_at: nonceExpiresAt }), { ok: true });
    assert.equal(nonceFirst.storage.alarm, nonceAlarm, "nonce Alarm must be exp + 2000 ms");
    await nonceFirst.upload.start({ owner, repo, total_size: 1, purpose: "after-nonce", encoding: "utf-8" });
    await nonceFirst.upload.append({ owner, sequence: 0, chunk: "x" });
    assert.equal(nonceFirst.storage.alarm, nonceAlarm, "session writes must not replace an earlier nonce Alarm");
    assert.ok(await nonceFirst.storage.get("signed_nonce"), "session writes must preserve the nonce record");

    // A session deadline earlier than the nonce deadline survives nonce consumption.
    const sessionFirst = makeSession();
    await sessionFirst.upload.start({ owner, repo, total_size: 1, purpose: "before-nonce", encoding: "utf-8" });
    const sessionAlarm = clock.now() + 1000;
    await sessionFirst.storage.setAlarm(sessionAlarm);
    assert.equal(sessionFirst.storage.alarm, sessionAlarm);
    assert.deepEqual(await sessionFirst.upload.consumeNonce({ expires_at: clock.now() + 5000 }), { ok: true });
    assert.equal(sessionFirst.storage.alarm, sessionAlarm, "nonce writes must not replace an earlier session Alarm");
    assert.ok(await sessionFirst.storage.get("signed_nonce"), "nonce consumption must preserve its record");
  });
});

test("nonce Alarm cleanup removes only nonce data and preserves session meta/chunks", async () => {
  await withClock(async clock => {
    const { upload, storage } = makeSession();
    await upload.start({ owner, repo, total_size: 2, purpose: "nonce-alarm", encoding: "utf-8" });
    await upload.append({ owner, sequence: 0, chunk: "a" });
    const meta = await storage.get("meta");
    const chunk = await storage.get("chunk:0");
    assert.deepEqual(await upload.consumeNonce({ expires_at: clock.now() + 1000 }), { ok: true });
    clock.advance(3000);
    await upload.alarm();
    assert.equal(await storage.get("signed_nonce"), undefined);
    assert.deepEqual(await storage.get("meta"), meta);
    assert.deepEqual(new Uint8Array(await storage.get("chunk:0")), new Uint8Array(chunk));
    assert.equal(storage.alarm, meta.expires_at);
  });
});

async function signedRequest({ name = "blob_upload_start", args = { repo, total_size: 1, purpose: "boundary", encoding: "utf-8" }, iat, exp, nonce = crypto.randomUUID() }) {
  const secret = "test-mcp-dispatch-token";
  const now = Math.floor(Date.now() / 1000);
  const body = { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name, arguments: args } };
  const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === "object"
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value;
  const bodyHash = createHash("sha256").update(JSON.stringify(normalize({ name, arguments: args }))).digest("hex");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey("raw", Buffer.from(secret), "HKDF", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: Buffer.from("openmanus-blob-installation-token-v1"), info: Buffer.from("my-github-mcp-context-token") },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("installation-token-fixture"));
  const context = {
    aud: "my-github-mcp", user: "user-1", task_id: "task-time-boundary", repo, installation_id: "42",
    installation_token_ciphertext: Buffer.from(ciphertext).toString("base64url"),
    installation_token_iv: Buffer.from(iv).toString("base64url"), request_id: "request-boundary-1234",
    nonce, body_sha256: bodyHash, iat: iat ?? now, exp: exp ?? now + 60,
    allowedRepos: [repo], allowed_paths: [],
  };
  const payload = Buffer.from(JSON.stringify(context)).toString("base64url");
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return new Request("https://mcp.internal/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret,
      "X-Openmanus-Context": payload, "X-Openmanus-Signature": signature },
    body: JSON.stringify(body),
  });
}
async function invoke(request) {
  const sessions = new Map();
  const namespace = {
    idFromName: name => name,
    get: id => {
      if (!sessions.has(id)) sessions.set(id, makeSession().upload);
      const upload = sessions.get(id);
      return { fetch: (url, init) => upload.fetch(new Request(url, init)) };
    },
  };
  const env = {
    MCP_DISPATCH_TOKEN: "test-mcp-dispatch-token",
    GATEWAY_GITHUB_TOKEN: "ghp_test_fixture_secret_token_1234567890",
    MCP_ALLOWED_REPOSITORIES: JSON.stringify(["tianxin1300/*"]), BLOB_UPLOADS: namespace,
  };
  const response = await mcpWorker.fetch(request, env);
  return response.json();
}

test("iat boundary accepts +2 seconds", async () => withClock(async clock => {
  const now = Math.floor(clock.now() / 1000);
  const result = await invoke(await signedRequest({ iat: now + 2, exp: now + 60 }));
  assert.ok(result.result, JSON.stringify(result));
}));
test("iat boundary rejects +3 seconds", async () => withClock(async clock => {
  const now = Math.floor(clock.now() / 1000);
  const result = await invoke(await signedRequest({ iat: now + 3, exp: now + 60 }));
  assert.ok(result.error, JSON.stringify(result));
}));
test("exp boundary accepts -2 seconds", async () => withClock(async clock => {
  const now = Math.floor(clock.now() / 1000);
  const result = await invoke(await signedRequest({ iat: now - 60, exp: now - 2 }));
  assert.ok(result.result, JSON.stringify(result));
}));
test("exp boundary rejects -3 seconds", async () => withClock(async clock => {
  const now = Math.floor(clock.now() / 1000);
  const result = await invoke(await signedRequest({ iat: now - 60, exp: now - 3 }));
  assert.ok(result.error, JSON.stringify(result));
}));

test("changing the signed tool name from blob_upload_start to blob_upload_append is rejected", async () => withClock(async clock => {
  const now = Math.floor(clock.now() / 1000);
  const args = { repo, total_size: 1, purpose: "boundary", encoding: "utf-8" };
  const original = await signedRequest({ name: "blob_upload_start", args, iat: now, exp: now + 60 });
  const independentlySigned = await signedRequest({
    name: "blob_upload_start", args, iat: now, exp: now + 60, nonce: crypto.randomUUID(),
  });
  const originalContext = JSON.parse(Buffer.from(original.headers.get("X-Openmanus-Context"), "base64url").toString());
  const tamperContext = JSON.parse(Buffer.from(independentlySigned.headers.get("X-Openmanus-Context"), "base64url").toString());
  assert.notEqual(originalContext.nonce, tamperContext.nonce, "control and tampered requests must use distinct nonces");

  const controlResult = await invoke(original);
  assert.ok(controlResult.result, JSON.stringify(controlResult));

  const body = await independentlySigned.json();
  body.params.name = "blob_upload_append";
  const changedTool = new Request(independentlySigned.url, {
    method: "POST", headers: independentlySigned.headers, body: JSON.stringify(body),
  });
  const tamperedResult = await invoke(changedTool);
  assert.equal(tamperedResult.error?.code, -32001, JSON.stringify(tamperedResult));
  assert.equal(tamperedResult.error?.message, "Gateway authorization context required", JSON.stringify(tamperedResult));
}));