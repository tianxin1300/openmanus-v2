import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BlobUploadSession, MAX_BLOB_BYTES, MAX_CHUNK_BYTES, MAX_CHUNKS, FINALIZED_RETENTION_MS } from "../../integrations/my-github-mcp/blob-upload-session.mjs";

class FakeStorage {
  constructor() { this.values = new Map(); this.alarm = null; }
  async get(key, type) {
    const value = this.values.get(key);
    if (value === undefined) return undefined;
    if (type === "arrayBuffer") return value.slice(0);
    return value;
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

test("expired finalize lease rolls back to open via access and alarm", async () => {
  const { upload, storage } = session();
  await upload.start({ owner, repo, total_size: 1, purpose: "lease", encoding: "utf-8" });
  await upload.append({ owner, sequence: 0, chunk: "a" });
  await upload.prepareFinalize({ owner });
  const meta = await storage.get("meta");
  meta.finalize_token_expires_at = Date.now() - 1;
  meta.expires_at = Date.now() + 60000;
  await storage.put("meta", meta);
  await upload.alarm();
  assert.equal((await storage.get("meta")).state, "open");
  const reprepared = await upload.prepareFinalize({ owner });
  assert.equal(reprepared.ok, true);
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
  const { upload, storage } = session();
  await upload.start({ owner, repo, total_size: 1, purpose: "retention", encoding: "utf-8" });
  await upload.append({ owner, sequence: 0, chunk: "a" });
  const prepared = await upload.prepareFinalize({ owner });
  const sha = gitBlobSha(new TextEncoder().encode("a"));
  const before = Date.now();
  await upload.finalize({ owner, sha, finalize_token: prepared.finalize_token });
  const meta = await storage.get("meta");
  assert.ok(meta.retention_expires_at >= before + FINALIZED_RETENTION_MS);
  assert.ok(Math.abs(storage.alarm - meta.retention_expires_at) < 1000);
  // Simulate a crash that left a chunk behind; alarm before retention keeps all.
  await storage.put("chunk:0", new TextEncoder().encode("a").buffer);
  await upload.alarm();
  assert.ok(await storage.get("meta"));
  // After retention, alarm deletes meta and residual chunks.
  meta.retention_expires_at = Date.now() - 1;
  await storage.put("meta", meta);
  await upload.alarm();
  assert.equal(await storage.get("meta"), undefined);
  assert.equal(await storage.get("chunk:0"), undefined);
  assert.deepEqual(await upload.prepareFinalize({ owner }), { ok: false, error: "upload_not_found" });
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
  const call = async (name, args, taskId = "task-blob-1") => {
    const now = Math.floor(Date.now() / 1000);
    const context = { aud: "my-github-mcp", iat: now, exp: now + 60, repo, user: "user-1", installation_id: "42", installation_token: "installation-token-fixture", task_id: taskId, request_id: "request-12345678", allowed_paths: [] };
    const payload = Buffer.from(JSON.stringify(context)).toString("base64url");
    const signature = createHmac("sha256", "test-mcp-dispatch-token").update(payload).digest("base64url");
    const res = await mcpWorker.fetch(new Request("https://mcp.internal/mcp", { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + "test-mcp-dispatch-token", "X-Openmanus-Context": payload, "X-Openmanus-Signature": signature },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }), env);
    const data = await res.json();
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
    globalThis.fetch = async () => Response.json({ message: "boom" }, { status: 500 });
    assert.match((await fin(id1)).error, /github_blob_create_failed_http_500/);
    globalThis.fetch = async () => Response.json({ sha: shaOf("ab") });
    assert.deepEqual(await fin(id1), { upload_id: id1, sha: shaOf("ab"), size_bytes: 2, idempotent: false });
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
