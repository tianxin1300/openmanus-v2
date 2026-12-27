import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BlobUploadSession, MAX_BLOB_BYTES, MAX_CHUNK_BYTES, MAX_CHUNKS, FINALIZED_RETENTION_MS, FINALIZE_TOKEN_TTL_MS, UPLOAD_TTL_MS } from "../../integrations/my-github-mcp/blob-upload-session.mjs";

class FakeStorage {
  constructor() { this.values = new Map(); this.alarm = null; }
  async get(key, options) {
    // Mirror the real Durable Object storage contract: get(key, options?)
    // where options is an object. The Workers KV "arrayBuffer" type string
    // throws in production; the fake must throw too or it hides that bug.
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      throw new TypeError("storage.get options must be an object");
    }
    const value = this.values.get(key);
    if (value === undefined) return undefined;
    return value instanceof ArrayBuffer ? value.slice(0) : value;
  }
  async put(key, value) { this.values.set(key, value instanceof ArrayBuffer ? value.slice(0) : value); }
  async delete(key) { this.values.delete(key); }
  async deleteAll() { this.values.clear(); }
  async setAlarm(value) { this.alarm = value; }
}

function session() {
  const storage = new FakeStorage();
  return { upload: new BlobUploadSession({ storage }), storage };
}
function gitBlobSha(bytes) {
  const header = Buffer.from(`blob ${bytes.byteLength}\0`);
  return createHash("sha1").update(Buffer.concat([header, Buffer.from(bytes)])).digest("hex");
}

// Simulated clock: product code reads Date.now(), so tests advance time
// through the real start/append/prepare paths without editing stored meta.
async function withClock(fn) {
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try { return await fn({ advance: (ms) => { now += ms; }, now: () => now }); }
  finally { Date.now = realNow; }
}

const owner = "user-1|installation-1|tianxin1300/openmanus-v2";
const repo = "tianxin1300/openmanus-v2";

test("joins real UTF-8 chunks and produces the Git blob SHA", async () => {
  const { upload } = session();
  const bytes = new TextEncoder().encode("第一块\\n第二块\\0binary-like");
  assert.deepEqual((await upload.start({ owner, repo, total_size: bytes.byteLength, purpose: "patch", encoding: "utf-8" })).ok, true);
  await upload.append({ owner, sequence: 0, chunk: "第一块\\n" });
  await upload.append({ owner, sequence: 1, chunk: "第二块\\0binary-like" });
  const prepared = await upload.prepareFinalize({ owner });
  const actual = Uint8Array.from(Buffer.from(prepared.content_b64, "base64"));
  assert.deepEqual(actual, bytes);
  const sha = gitBlobSha(actual);
  assert.equal(prepared.expected_sha, sha);
  assert.equal((await upload.finalize({ owner, sha, finalize_token: prepared.finalize_token })).finalized_sha, sha);
  assert.equal((await upload.finalize({ owner, sha })).idempotent, true);
});

test("rejects out of order, duplicate, missing and out-of-range sequences", async () => {
  const { upload } = session();
  await upload.start({ owner, repo, total_size: 5, purpose: "negative", encoding: "utf-8" });
  assert.equal((await upload.append({ owner, sequence: 1, chunk: "x" })).error, "upload_sequence_out_of_order");
  await upload.append({ owner, sequence: 0, chunk: "ab" });
  assert.equal((await upload.append({ owner, sequence: 0, chunk: "c" })).error, "upload_duplicate_sequence");
  assert.equal((await upload.append({ owner, sequence: 9, chunk: "x" })).error, "upload_sequence_invalid");
  assert.equal((await upload.prepareFinalize({ owner })).error, "upload_missing_chunks");
});

test("rejects cross-owner access and expired sessions", async () => {
  const { upload, storage } = session();
  await upload.start({ owner, repo, total_size: 1, purpose: "owner", encoding: "utf-8" });
  assert.equal((await upload.append({ owner: "other|installation|" + repo, sequence: 0, chunk: "x" })).error, "upload_not_found");
  const meta = await storage.get("meta");
  meta.expires_at = Date.now() - 1;
  await storage.put("meta", meta);
  await assert.rejects(() => upload.append({ owner, sequence: 0, chunk: "x" }), /upload_expired/);
  assert.equal(await storage.get("meta"), undefined);
});

test("enforces the 20 MiB total limit and finalizes only once", async () => {
  const tooLarge = session();
  assert.equal((await tooLarge.upload.start({ owner, repo, total_size: MAX_BLOB_BYTES + 1, purpose: "limit", encoding: "base64" })).error, "upload_total_size_exceeded");
  const exact = session();
  await exact.upload.start({ owner, repo, total_size: 1, purpose: "limit", encoding: "base64" });
  assert.equal((await exact.upload.append({ owner, sequence: 0, chunk: "!!!!" })).error, "upload_chunk_encoding_invalid");
  await exact.upload.append({ owner, sequence: 0, chunk: "YQ==" });
  const sha = gitBlobSha(new TextEncoder().encode("a"));
  const prepared = await exact.upload.prepareFinalize({ owner });
  assert.equal((await exact.upload.finalize({ owner, sha, finalize_token: prepared.finalize_token })).idempotent, false);
  assert.equal((await exact.upload.finalize({ owner, sha })).idempotent, true);
  assert.equal((await exact.upload.finalize({ owner, sha: "0000000000000000000000000000000000000000" })).error, "upload_finalize_sha_conflict");
});

test("nonexistent and cross-owner sessions are indistinguishable", async () => {
  const missing = session();
  const present = session();
  await present.upload.start({ owner, repo, total_size: 1, purpose: "owner", encoding: "utf-8" });
  const stranger = "other|installation|task|" + repo;
  for (const action of [
    (u, o) => u.append({ owner: o, sequence: 0, chunk: "x" }),
    (u, o) => u.prepareFinalize({ owner: o }),
    (u, o) => u.finalize({ owner: o, sha: "0".repeat(40), finalize_token: "nope" }),
    (u, o) => u.rollbackFinalize({ owner: o, finalize_token: "nope" }),
  ]) {
    const a = await action(missing.upload, owner);
    const b = await action(present.upload, stranger);
    assert.deepEqual(a, { ok: false, error: "upload_not_found" });
    assert.deepEqual(b, a);
  }
  // Cross-owner probes must not delete or mutate, even past expiry/finalized.
  const meta = await present.storage.get("meta");
  meta.expires_at = Date.now() - 1;
  await present.storage.put("meta", meta);
  assert.deepEqual(await present.upload.append({ owner: stranger, sequence: 0, chunk: "x" }), { ok: false, error: "upload_not_found" });
  assert.ok(await present.storage.get("meta"), "cross-owner probe must not delete the session");
  await assert.rejects(() => present.upload.append({ owner, sequence: 0, chunk: "x" }), /upload_expired/);
});

test("finalizing state rejects append, wrong tokens, and concurrent prepare", async () => {
  const { upload } = session();
  await upload.start({ owner, repo, total_size: 2, purpose: "state", encoding: "utf-8" });
  await upload.append({ owner, sequence: 0, chunk: "ab" });
  const sha = gitBlobSha(new TextEncoder().encode("ab"));
  // Finalize without prepare (no token) is rejected.
  assert.equal((await upload.finalize({ owner, sha })).error, "upload_finalize_token_invalid");
  // Real interleave: two prepares race, exactly one claims the session.
  const [p1, p2] = await Promise.all([upload.prepareFinalize({ owner }), upload.prepareFinalize({ owner })]);
  const winners = [p1, p2].filter(p => p.ok);
  const losers = [p1, p2].filter(p => !p.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers[0].error, "upload_finalizing");
  assert.ok(winners[0].finalize_token);
  // Append during finalizing is rejected with the state error, not sequence errors.
  assert.equal((await upload.append({ owner, sequence: 1, chunk: "c" })).error, "upload_finalizing");
  // Wrong token cannot finalize or roll back; session stays finalizing.
  assert.equal((await upload.finalize({ owner, sha, finalize_token: "wrong" })).error, "upload_finalize_token_invalid");
  assert.equal((await upload.rollbackFinalize({ owner, finalize_token: "wrong" })).error, "upload_finalize_token_invalid");
  assert.equal((await upload.append({ owner, sequence: 1, chunk: "c" })).error, "upload_finalizing");
  // Correct token finalizes; same-SHA replay stays idempotent without a token.
  assert.equal((await upload.finalize({ owner, sha, finalize_token: winners[0].finalize_token })).idempotent, false);
  assert.equal((await upload.finalize({ owner, sha })).idempotent, true);
  assert.equal((await upload.append({ owner, sequence: 1, chunk: "c" })).error, "upload_already_finalized");
});

test("rollback after GitHub failure reopens the session", async () => {
  const { upload } = session();
  await upload.start({ owner, repo, total_size: 2, purpose: "rollback", encoding: "utf-8" });
  await upload.append({ owner, sequence: 0, chunk: "ab" });
  const prepared = await upload.prepareFinalize({ owner });
  assert.equal((await upload.append({ owner, sequence: 1, chunk: "c" })).error, "upload_finalizing");
  const rolled = await upload.rollbackFinalize({ owner, finalize_token: prepared.finalize_token });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.state, "open");
  // No longer blocked by finalizing: append now fails only on content bounds,
  // and a fresh prepare issues a new token that can finalize.
  assert.notEqual((await upload.append({ owner, sequence: 1, chunk: "c" })).error, "upload_finalizing");
  const reprepared = await upload.prepareFinalize({ owner });
  assert.equal(reprepared.ok, true);
  assert.notEqual(reprepared.finalize_token, prepared.finalize_token);
  const sha = gitBlobSha(new TextEncoder().encode("ab"));
  assert.equal((await upload.finalize({ owner, sha, finalize_token: reprepared.finalize_token })).finalized_sha, sha);
});

test("lease expiry recovers open with a fresh window via alarm and via access", async () => {
  // Real path, no meta edits: prepare lands 1 minute before the session TTL,
  // so the 5-minute lease outlives expires_at. Advancing past the lease must
  // recover the session, not delete it for the already-passed expires_at.
  for (const mode of ["alarm", "access"]) {
    await withClock(async (clock) => {
      const { upload, storage } = session();
      const started = await upload.start({ owner, repo, total_size: 2, purpose: "lease", encoding: "utf-8" });
      clock.advance(UPLOAD_TTL_MS - 60_000);
      assert.equal((await upload.append({ owner, sequence: 0, chunk: "ab" })).ok, true);
      const prepared = await upload.prepareFinalize({ owner });
      assert.equal(prepared.ok, true);
      // Prepare must not move the session expiry to the lease deadline.
      let meta = await storage.get("meta");
      assert.equal(meta.expires_at, started.expires_at);
      assert.equal(meta.finalize_lease_expires_at, clock.now() + FINALIZE_TOKEN_TTL_MS);
      assert.equal(storage.alarm, meta.finalize_lease_expires_at);
      // Advance past both the lease and the original session expiry.
      clock.advance(FINALIZE_TOKEN_TTL_MS + 60_000);
      assert.ok(clock.now() > started.expires_at);
      if (mode === "alarm") {
        await upload.alarm();
      } else {
        // A cross-owner probe must not trigger recovery side effects.
        const before = JSON.stringify(await storage.get("meta"));
        assert.deepEqual(await upload.append({ owner: "stranger|i|t|" + repo, sequence: 1, chunk: "c" }), { ok: false, error: "upload_not_found" });
        assert.equal(JSON.stringify(await storage.get("meta")), before);
      }
      // Append reaches open-state validation (content is already complete, so
      // it is bounded by total_size) instead of expired/not_found/finalizing.
      assert.equal((await upload.append({ owner, sequence: 1, chunk: "c" })).error, "upload_total_size_exceeded");
      meta = await storage.get("meta");
      assert.ok(meta, mode + ": session must survive lease recovery");
      assert.equal(meta.state, "open");
      assert.equal(meta.finalize_token, null);
      assert.ok(meta.expires_at >= clock.now() + UPLOAD_TTL_MS - 1000, mode + ": fresh full window");
      assert.equal(storage.alarm, meta.expires_at, mode + ": alarm reset to new expiry");
      assert.ok(await storage.get("chunk:0"), mode + ": chunks intact");
      // A fresh prepare issues a new token and finalize succeeds.
      const reprepared = await upload.prepareFinalize({ owner });
      assert.equal(reprepared.ok, true);
      assert.notEqual(reprepared.finalize_token, prepared.finalize_token);
      const sha = gitBlobSha(new TextEncoder().encode("ab"));
      assert.equal(reprepared.expected_sha, sha);
      assert.equal((await upload.finalize({ owner, sha, finalize_token: reprepared.finalize_token })).finalized_sha, sha);
    });
  }
});

test("explicit rollback after original expiry recovers open with a fresh window", async () => {
  // Real path, simulated clock, no meta edits: prepare lands 1 minute before
  // the session TTL; advancing 2 minutes puts now past the original
  // expires_at while the 5-minute lease is still valid. An explicit rollback
  // at that point must recover open with a fresh window, not delete.
  await withClock(async (clock) => {
    const { upload, storage } = session();
    const started = await upload.start({ owner, repo, total_size: 2, purpose: "rollback-expiry", encoding: "utf-8" });
    clock.advance(UPLOAD_TTL_MS - 60_000);
    assert.equal((await upload.append({ owner, sequence: 0, chunk: "ab" })).ok, true);
    const prepared = await upload.prepareFinalize({ owner });
    assert.equal(prepared.ok, true);
    clock.advance(120_000);
    assert.ok(clock.now() > started.expires_at, "original expires_at has passed");
    let meta = await storage.get("meta");
    assert.ok(meta.finalize_lease_expires_at > clock.now(), "lease still valid at rollback");
    const rolled = await upload.rollbackFinalize({ owner, finalize_token: prepared.finalize_token });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.state, "open");
    meta = await storage.get("meta");
    assert.ok(meta, "session must survive explicit rollback past original expiry");
    assert.equal(meta.state, "open");
    assert.equal(meta.finalize_token, null);
    assert.equal(meta.expires_at, clock.now() + UPLOAD_TTL_MS, "fresh full 15-minute window from rollback");
    assert.equal(storage.alarm, meta.expires_at, "alarm updated to new expiry");
    const chunk = await storage.get("chunk:0");
    assert.ok(chunk, "chunks intact");
    assert.equal(new TextDecoder().decode(chunk), "ab");
    // Re-prepare issues a new token and finalize succeeds with matching SHA.
    const reprepared = await upload.prepareFinalize({ owner });
    assert.equal(reprepared.ok, true);
    assert.notEqual(reprepared.finalize_token, prepared.finalize_token);
    const sha = gitBlobSha(new TextEncoder().encode("ab"));
    assert.equal(reprepared.expected_sha, sha);
    assert.equal((await upload.finalize({ owner, sha, finalize_token: reprepared.finalize_token })).finalized_sha, sha);
  });
});

test("concurrent appends of the same sequence admit exactly one", async () => {
  const { upload } = session();
  await upload.start({ owner, repo, total_size: 4, purpose: "race", encoding: "utf-8" });
  const results = await Promise.all([
    upload.append({ owner, sequence: 0, chunk: "ab" }),
    upload.append({ owner, sequence: 0, chunk: "cd" }),
  ]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => r.error === "upload_duplicate_sequence").length, 1);
});

test("finalized meta is retained 24h then alarm reclaims meta and residual chunks", async () => {
  await withClock(async (clock) => {
    const { upload, storage } = session();
    await upload.start({ owner, repo, total_size: 1, purpose: "retention", encoding: "utf-8" });
    await upload.append({ owner, sequence: 0, chunk: "a" });
    const prepared = await upload.prepareFinalize({ owner });
    const sha = gitBlobSha(new TextEncoder().encode("a"));
    const before = clock.now();
    await upload.finalize({ owner, sha, finalize_token: prepared.finalize_token });
    const meta = await storage.get("meta");
    assert.equal(meta.retention_expires_at, before + FINALIZED_RETENTION_MS);
    assert.equal(storage.alarm, meta.retention_expires_at);
    // Simulate a crash that left a chunk behind; alarm before retention keeps all.
    await storage.put("chunk:0", new TextEncoder().encode("a").buffer);
    clock.advance(FINALIZED_RETENTION_MS - 1000);
    await upload.alarm();
    assert.ok(await storage.get("meta"));
    assert.equal((await upload.finalize({ owner, sha })).idempotent, true);
    // Real time advance past retention: alarm deletes meta and residual chunks,
    // and repeat finalize/prepare afterwards return upload_not_found.
    clock.advance(2000);
    await upload.alarm();
    assert.equal(await storage.get("meta"), undefined);
    assert.equal(await storage.get("chunk:0"), undefined);
    assert.deepEqual(await upload.finalize({ owner, sha }), { ok: false, error: "upload_not_found" });
    assert.deepEqual(await upload.prepareFinalize({ owner }), { ok: false, error: "upload_not_found" });
  });
});

test("chunk, chunk-count and total-size boundaries are exact", async () => {
  // Single chunk of exactly 32 KiB passes; 32 KiB + 1 byte is rejected.
  const exactChunk = session();
  await exactChunk.upload.start({ owner, repo, total_size: MAX_CHUNK_BYTES, purpose: "b", encoding: "utf-8" });
  assert.equal((await exactChunk.upload.append({ owner, sequence: 0, chunk: "a".repeat(MAX_CHUNK_BYTES) })).ok, true);
  const overChunk = session();
  await overChunk.upload.start({ owner, repo, total_size: MAX_CHUNK_BYTES + 1, purpose: "b", encoding: "utf-8" });
  assert.equal((await overChunk.upload.append({ owner, sequence: 0, chunk: "a".repeat(MAX_CHUNK_BYTES + 1) })).error, "upload_chunk_size_invalid");
  // Total size exactly at the 20 MiB cap starts; one byte over is rejected.
  const exactTotal = session();
  assert.equal((await exactTotal.upload.start({ owner, repo, total_size: MAX_BLOB_BYTES, purpose: "b", encoding: "base64" })).ok, true);
  const overTotal = session();
  assert.equal((await overTotal.upload.start({ owner, repo, total_size: MAX_BLOB_BYTES + 1, purpose: "b", encoding: "base64" })).error, "upload_total_size_exceeded");
  // 8192 one-byte chunks (sequences 0..8191) complete; sequence 8192 is invalid.
  const many = session();
  await many.upload.start({ owner, repo, total_size: MAX_CHUNKS, purpose: "b", encoding: "utf-8" });
  for (let sequence = 0; sequence < MAX_CHUNKS; sequence++) {
    const r = await many.upload.append({ owner, sequence, chunk: "x" });
    if (!r.ok) assert.fail("sequence " + sequence + " rejected: " + r.error);
  }
  assert.equal((await many.upload.prepareFinalize({ owner })).ok, true);
  const tooMany = session();
  await tooMany.upload.start({ owner, repo, total_size: MAX_CHUNKS + 1, purpose: "b", encoding: "utf-8" });
  assert.equal((await tooMany.upload.append({ owner, sequence: MAX_CHUNKS, chunk: "x" })).error, "upload_sequence_invalid");
});

test("uploads exactly 20 MiB in 32 KiB chunks and finalizes with matching SHA", async () => {
  const { upload, storage } = session();
  assert.equal((await upload.start({ owner, repo, total_size: MAX_BLOB_BYTES, purpose: "big", encoding: "base64" })).ok, true);
  const chunkCount = MAX_BLOB_BYTES / MAX_CHUNK_BYTES;
  const parts = [];
  for (let sequence = 0; sequence < chunkCount; sequence++) {
    // Deterministic distinct real bytes per chunk (sequence stamped in head).
    const chunk = Buffer.alloc(MAX_CHUNK_BYTES, sequence & 0xff);
    chunk.writeUInt16LE(sequence, 0);
    parts.push(chunk);
    const r = await upload.append({ owner, sequence, chunk: chunk.toString("base64") });
    if (!r.ok) assert.fail("sequence " + sequence + " rejected: " + r.error);
  }
  const expected = Buffer.concat(parts);
  assert.equal(expected.byteLength, MAX_BLOB_BYTES);
  const prepared = await upload.prepareFinalize({ owner });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.size, MAX_BLOB_BYTES);
  const sha = gitBlobSha(expected);
  assert.equal(prepared.expected_sha, sha);
  assert.equal(Buffer.from(prepared.content_b64, "base64").equals(expected), true);
  assert.equal((await upload.finalize({ owner, sha, finalize_token: prepared.finalize_token })).finalized_sha, sha);
  assert.equal(await storage.get("chunk:0"), undefined);
});

// Worker-level: existence hiding, rollback on GitHub failure, in-flight finalize.
import mcpWorker from "../../integrations/my-github-mcp/worker.js";
import { createHmac } from "node:crypto";

test("worker hides existence, rolls back on GitHub failure, blocks in-flight append", async () => {
  const sessions = new Map();
  const namespace = { idFromName: (name) => name, get: (id) => {
    if (!sessions.has(id)) sessions.set(id, session().upload);
    const upload = sessions.get(id);
    return { fetch: (url, init) => upload.fetch(new Request(url, init)) };
  } };
  const env = { MCP_DISPATCH_TOKEN: "test-mcp-dispatch-token", GATEWAY_GITHUB_TOKEN: "ghp_test_fixture_secret_token_1234567890", MCP_ALLOWED_REPOSITORIES: JSON.stringify(["tianxin1300/*"]), BLOB_UPLOADS: namespace };
  const callRaw = async (name, args, opts = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const secret = "test-mcp-dispatch-token";
    const body = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } };
    const normalize = value => Array.isArray(value) ? value.map(normalize) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k => [k, normalize(value[k])])) : value;
    const bodyHash = createHash("sha256").update(JSON.stringify(normalize({ name, arguments: args }))).digest("hex");
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const material = await crypto.subtle.importKey("raw", Buffer.from(secret), "HKDF", false, ["deriveKey"]);
    const aesKey = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: Buffer.from("openmanus-blob-installation-token-v1"), info: Buffer.from("my-github-mcp-context-token") }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("installation-token-fixture"));
    const context = { aud: "my-github-mcp", iat: now, exp: now + 60, repo: opts.contextRepo || repo, user: opts.user || "user-1", installation_id: "42",
      installation_token_ciphertext: Buffer.from(cipher).toString("base64url"), installation_token_iv: Buffer.from(iv).toString("base64url"),
      task_id: opts.taskId || "task-blob-1", request_id: "request-12345678", nonce: crypto.randomUUID(), body_sha256: bodyHash, allowed_paths: [] };
    const payload = Buffer.from(JSON.stringify(context)).toString("base64url");
    const signature = createHmac("sha256", secret).update(payload).digest("base64url");
    const res = await mcpWorker.fetch(new Request("https://mcp.internal/mcp", { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret, "X-Openmanus-Context": payload, "X-Openmanus-Signature": signature },
      body: JSON.stringify(body) }), env);
    return { status: res.status, data: await res.json() };
  };
  const call = async (name, args, taskId) => {
    const { data } = await callRaw(name, args, { taskId });
    return data.error ? { error: data.error.message } : JSON.parse(data.result.content[0].text);
  };
  const fin = (id, task) => call("blob_upload_finalize", { repo, upload_id: id }, task);
  const start2 = async (chunk) => { const s = await call("blob_upload_start", { repo, total_size: 2, purpose: "patch", encoding: "utf-8" });
    await call("blob_upload_append", { repo, upload_id: s.upload_id, sequence: 0, chunk }); return s.upload_id; };
  const shaOf = (c) => gitBlobSha(new TextEncoder().encode(c));
  const originalFetch = globalThis.fetch;
  try {
    const id1 = await start2("ab");
    const missingId = "blob-upload-00000000-0000-4000-8000-000000000000";
    const missingAppend = await call("blob_upload_append", { repo, upload_id: missingId, sequence: 0, chunk: "x" });
    assert.match(missingAppend.error, /upload_not_found/);
    assert.equal((await call("blob_upload_append", { repo, upload_id: id1, sequence: 0, chunk: "x" }, "task-blob-2")).error, missingAppend.error);
    assert.equal((await fin(id1, "task-blob-2")).error, (await fin(missingId)).error);
    // Full JSON-RPC responses (same request id) are field-for-field identical
    // for a nonexistent id vs cross-task, cross-user and cross-repo access,
    // for both append and finalize. No field is excluded from comparison.
    const otherRepo = "tianxin1300/other-repo";
    for (const [name, argsFor] of [
      ["blob_upload_append", (id, r) => ({ repo: r, upload_id: id, sequence: 0, chunk: "x" })],
      ["blob_upload_finalize", (id, r) => ({ repo: r, upload_id: id })],
    ]) {
      const missing = await callRaw(name, argsFor(missingId, repo));
      assert.match(JSON.stringify(missing.data), /upload_not_found/);
      assert.deepEqual(await callRaw(name, argsFor(id1, repo), { taskId: "task-blob-2" }), missing);
      assert.deepEqual(await callRaw(name, argsFor(id1, repo), { user: "user-2" }), missing);
      assert.deepEqual(await callRaw(name, argsFor(id1, otherRepo), { contextRepo: otherRepo }), missing);
    }
    globalThis.fetch = async () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    assert.match((await fin(id1)).error, /github_blob_create_failed_http_403:Resource not accessible by integration/);
    // Blob creation must use the server gateway token, not the signed
    // context's installation token (contents:read-only in production).
    let blobAuth = "";
    globalThis.fetch = async (url, init) => { blobAuth = init?.headers?.Authorization || ""; return Response.json({ sha: shaOf("ab") }); };
    assert.deepEqual(await fin(id1), { upload_id: id1, sha: shaOf("ab"), size_bytes: 2, idempotent: false });
    assert.equal(blobAuth, "Bearer " + env.GATEWAY_GITHUB_TOKEN);
    assert.notEqual(blobAuth, "Bearer installation-token-fixture");
    const id2 = await start2("zz");
    let releaseGithub, githubCalls = 0;
    globalThis.fetch = async () => { githubCalls += 1; await new Promise(r => { releaseGithub = r; }); return Response.json({ sha: shaOf("zz") }); };
    const firstFinalize = fin(id2);
    await new Promise(r => setTimeout(r, 50));
    assert.match((await call("blob_upload_append", { repo, upload_id: id2, sequence: 1, chunk: "q" })).error, /upload_finalizing/);
    assert.match((await fin(id2)).error, /upload_finalizing/);
    releaseGithub();
    assert.deepEqual(await firstFinalize, { upload_id: id2, sha: shaOf("zz"), size_bytes: 2, idempotent: false });
    assert.equal(githubCalls, 1);
  } finally { globalThis.fetch = originalFetch; }
});
