import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BlobUploadSession, MAX_BLOB_BYTES } from "../../integrations/my-github-mcp/blob-upload-session.mjs";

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
  const header = Buffer.from(`blob ${bytes.byteLength}\\0`);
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
  assert.equal((await upload.finalize({ owner, sha })).finalized_sha, sha);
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
  assert.equal((await upload.append({ owner: "other|installation|" + repo, sequence: 0, chunk: "x" })).error, "upload_owner_mismatch");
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
  assert.equal((await exact.upload.finalize({ owner, sha })).idempotent, false);
  assert.equal((await exact.upload.finalize({ owner, sha })).idempotent, true);
  assert.equal((await exact.upload.finalize({ owner, sha: "0000000000000000000000000000000000000000" })).error, "upload_finalize_sha_conflict");
});
