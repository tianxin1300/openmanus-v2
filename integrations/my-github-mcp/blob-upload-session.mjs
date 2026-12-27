export const MAX_BLOB_BYTES = 20 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 32 * 1024;
export const UPLOAD_TTL_MS = 15 * 60 * 1000;
// Chunks may be smaller than MAX_CHUNK_BYTES (e.g. UTF-8 boundary splits), so the
// sequence count is bounded separately instead of by ceil(total_size / MAX_CHUNK_BYTES).
export const MAX_CHUNKS = 8192;
// How long a finalize lease (state "finalizing") may be held while the worker
// creates the GitHub blob. If the worker dies mid-finalize, the lease expires
// and the session rolls back to "open" (lazily on access, or via alarm), so a
// crashed finalize can never wedge the session. The lease deadline
// (finalize_lease_expires_at) is separate from the session expiry
// (expires_at): prepare never moves expires_at, and lease-expiry recovery
// grants a fresh full session window instead of deleting the session.
export const FINALIZE_TOKEN_TTL_MS = 5 * 60 * 1000;
// Finalized meta is kept this long for idempotent finalize replay, then the
// alarm deletes meta plus any chunks a crash left behind.
export const FINALIZED_RETENTION_MS = 24 * 60 * 60 * 1000;

const enc = new TextEncoder();

function fail(error) {
  return { ok: false, error };
}

function isSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

function decodeChunk(value, encoding) {
  if (typeof value !== "string" || !value) throw new Error("upload_chunk_required");
  if (encoding === "utf-8") return enc.encode(value);
  if (encoding !== "base64" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error("upload_chunk_encoding_invalid");
  }
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function readBytes(storage, meta) {
  const parts = [];
  for (let sequence = 0; sequence < meta.next_sequence; sequence++) {
    // Durable Object storage.get(key, options?) takes an options object,
    // not the Workers KV "arrayBuffer" type string; passing the string
    // throws in production and prepare_finalize 400s. The stored value is
    // the ArrayBuffer written by append.
    const value = await storage.get("chunk:" + sequence);
    if (!value) throw new Error("upload_chunk_missing:" + sequence);
    parts.push(value instanceof Uint8Array ? value : new Uint8Array(value));
  }
  const bytes = new Uint8Array(meta.received_size);
  let offset = 0;
  for (const part of parts) {
    if (offset + part.byteLength > bytes.byteLength) throw new Error("upload_size_mismatch");
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  if (offset !== meta.received_size) throw new Error("upload_size_mismatch");
  return bytes;
}

async function gitBlobSha(bytes) {
  const header = enc.encode("blob " + bytes.byteLength + "\0");
  const framed = new Uint8Array(header.byteLength + bytes.byteLength);
  framed.set(header, 0);
  framed.set(bytes, header.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", framed);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// Session state machine: open -> finalizing -> finalized.
// prepareFinalize atomically (inside the serial queue) moves open -> finalizing
// and issues a one-time token; append is rejected while finalizing; finalize
// must present the token to reach finalized; rollbackFinalize with the token
// (or lease expiry) returns finalizing -> open when GitHub blob creation fails.
//
// Concurrency control: a per-object serial promise queue wraps every action.
// The DO input gate already serializes storage-only stretches, but it opens
// during non-storage awaits (prepareFinalize's crypto.subtle.digest), and
// blockConcurrencyWhile would block all concurrency unconditionally (Cloudflare
// reserves it for initialization/migration). The queue is narrower: it only
// serializes this session's own state transitions, which is exactly the
// read-modify-write surface that must stay atomic.
export class BlobUploadSession {
  constructor(state) {
    this.state = state;
    this.storage = state.storage;
    this.queue = Promise.resolve();
  }

  enqueue(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(() => {}, () => {});
    return run;
  }

  async setAlarm(when) {
    if (typeof this.storage.setAlarm !== "function") return;
    const existing = typeof this.storage.getAlarm === "function" ? await this.storage.getAlarm() : null;
    await this.storage.setAlarm(existing === null ? when : Math.min(existing, when));
  }

  // Lease deadline, tolerating meta written before the field was renamed.
  leaseExpiresAt(meta) {
    return meta.finalize_lease_expires_at ?? meta.finalize_token_expires_at ?? null;
  }

  // finalizing -> open after lease expiry (or explicit rollback): the session
  // gets a fresh full window from the recovery moment and the alarm is reset
  // to the new expiry, so recovery can never immediately delete the session
  // for an expires_at that passed while the lease was held.
  async recoverToOpen(meta, now) {
    meta.state = "open";
    meta.finalize_token = null;
    meta.finalize_lease_expires_at = null;
    delete meta.finalize_token_expires_at;
    meta.expires_at = Math.max(meta.expires_at || 0, now + UPLOAD_TTL_MS);
    await this.storage.put("meta", meta);
    await this.setAlarm(meta.expires_at);
  }

  // Existence must not leak: a missing session and a session owned by someone
  // else (any user/installation/task/repo mismatch) return the identical
  // upload_not_found result. The owner check runs before any expiry/state
  // disclosure, and a cross-owner probe never deletes or mutates the session.
  // Only the rightful owner can observe upload_expired for their own session.
  async loadForOwner(owner) {
    const meta = await this.storage.get("meta");
    if (!meta || meta.owner !== owner) return { error: fail("upload_not_found") };
    const now = Date.now();
    if (!meta.state) { // meta written before the state machine existed
      meta.state = meta.finalized_sha ? "finalized" : "open";
      if (meta.state === "finalized" && !meta.retention_expires_at) meta.retention_expires_at = now + FINALIZED_RETENTION_MS;
    }
    if (meta.state === "finalized") {
      if (meta.retention_expires_at && meta.retention_expires_at <= now) {
        await this.storage.deleteAll();
        return { error: fail("upload_not_found") };
      }
      return { meta };
    }
    if (meta.state === "finalizing" && this.leaseExpiresAt(meta) > now) return { meta };
    if (meta.state === "finalizing") {
      // Lease expired: the finalizing worker is gone, roll back to open with
      // a fresh session window (never delete for the pre-lease expires_at).
      await this.recoverToOpen(meta, now);
      return { meta };
    }
    if (meta.expires_at <= now) {
      await this.storage.deleteAll();
      throw new Error("upload_expired");
    }
    return { meta };
  }

  consumeNonce(input) { return this.enqueue(async () => {
    const expiresAt = Number(input.expires_at);
    const now = Date.now();
    if (!Number.isSafeInteger(expiresAt) || expiresAt < now - 2000 || expiresAt > now + 62000) return fail("nonce_expiry_invalid");
    if (await this.storage.get("signed_nonce")) return fail("signed_nonce_replayed");
    await this.storage.put("signed_nonce", { expires_at: expiresAt });
    await this.setAlarm(expiresAt + 2000);
    return { ok: true };
  }); }
  start(input) { return this.enqueue(() => this.startLocked(input)); }
  append(input) { return this.enqueue(() => this.appendLocked(input)); }
  prepareFinalize(input) { return this.enqueue(() => this.prepareFinalizeLocked(input)); }
  finalize(input) { return this.enqueue(() => this.finalizeLocked(input)); }
  rollbackFinalize(input) { return this.enqueue(() => this.rollbackFinalizeLocked(input)); }
  alarm() { return this.enqueue(() => this.alarmLocked()); }

  async startLocked(input) {
    if (await this.storage.get("meta")) return fail("upload_already_started");
    const totalSize = Number(input.total_size);
    if (!Number.isSafeInteger(totalSize) || totalSize < 1) return fail("upload_total_size_invalid");
    if (totalSize > MAX_BLOB_BYTES) return fail("upload_total_size_exceeded");
    if (typeof input.owner !== "string" || !input.owner) return fail("upload_owner_required");
    if (typeof input.repo !== "string" || !input.repo) return fail("upload_repo_required");
    if (!/^(?:utf-8|base64)$/.test(String(input.encoding || ""))) return fail("upload_encoding_invalid");
    if (typeof input.purpose !== "string" || !input.purpose.trim() || input.purpose.length > 160) return fail("upload_purpose_invalid");
    const meta = {
      owner: input.owner,
      repo: input.repo,
      purpose: input.purpose.trim(),
      encoding: input.encoding,
      total_size: totalSize,
      received_size: 0,
      next_sequence: 0,
      expires_at: Date.now() + UPLOAD_TTL_MS,
      state: "open",
      finalize_token: null,
      finalize_lease_expires_at: null,
      finalized_sha: null,
      finalized_at: null,
      retention_expires_at: null,
    };
    await this.storage.put("meta", meta);
    await this.setAlarm(meta.expires_at);
    return { ok: true, total_size: totalSize, max_chunk_size: MAX_CHUNK_BYTES, expires_at: meta.expires_at };
  }

  async appendLocked(input) {
    const loaded = await this.loadForOwner(input.owner);
    if (loaded.error) return loaded.error;
    const meta = loaded.meta;
    if (meta.state === "finalized") return fail("upload_already_finalized");
    if (meta.state === "finalizing") return fail("upload_finalizing");
    const sequence = Number(input.sequence);
    if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Math.min(meta.total_size, MAX_CHUNKS)) return fail("upload_sequence_invalid");
    if (sequence !== meta.next_sequence) return fail(sequence < meta.next_sequence ? "upload_duplicate_sequence" : "upload_sequence_out_of_order");
    let bytes;
    try { bytes = decodeChunk(input.chunk, meta.encoding); } catch (error) { return fail(error.message); }
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_CHUNK_BYTES) return fail("upload_chunk_size_invalid");
    if (meta.received_size + bytes.byteLength > meta.total_size) return fail("upload_total_size_exceeded");
    await this.storage.put("chunk:" + sequence, bytes.buffer);
    meta.received_size += bytes.byteLength;
    meta.next_sequence += 1;
    await this.storage.put("meta", meta);
    return { ok: true, sequence, received_size: meta.received_size, total_size: meta.total_size };
  }

  async prepareFinalizeLocked(input) {
    const loaded = await this.loadForOwner(input.owner);
    if (loaded.error) return loaded.error;
    const meta = loaded.meta;
    if (meta.state === "finalized") return { ok: true, finalized_sha: meta.finalized_sha, size: meta.total_size, idempotent: true };
    if (meta.state === "finalizing") return fail("upload_finalizing");
    if (meta.received_size !== meta.total_size || meta.next_sequence < 1) return fail("upload_missing_chunks");
    let bytes;
    try { bytes = await readBytes(this.storage, meta); } catch (error) { return fail(error.message); }
    if (bytes.byteLength !== meta.total_size) return fail("upload_size_mismatch");
    const expectedSha = await gitBlobSha(bytes);
    // Claim the session only after the content is proven readable, still inside
    // the serial queue, so no append/finalize can interleave with the claim.
    const now = Date.now();
    meta.state = "finalizing";
    meta.finalize_token = crypto.randomUUID();
    meta.finalize_lease_expires_at = now + FINALIZE_TOKEN_TTL_MS;
    delete meta.finalize_token_expires_at;
    // expires_at is deliberately untouched: the lease is a separate deadline.
    // While the lease is valid the session stays finalizable even if
    // expires_at passes; if the lease lapses, recovery grants a fresh window.
    await this.storage.put("meta", meta);
    await this.setAlarm(meta.finalize_lease_expires_at);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    return { ok: true, content_b64: btoa(binary), size: bytes.byteLength, repo: meta.repo, purpose: meta.purpose, expected_sha: expectedSha, finalize_token: meta.finalize_token };
  }

  async finalizeLocked(input) {
    const loaded = await this.loadForOwner(input.owner);
    if (loaded.error) return loaded.error;
    const meta = loaded.meta;
    if (meta.state === "finalized") return meta.finalized_sha === input.sha
      ? { ok: true, finalized_sha: meta.finalized_sha, size: meta.total_size, idempotent: true }
      : fail("upload_finalize_sha_conflict");
    if (meta.state !== "finalizing" || !meta.finalize_token || input.finalize_token !== meta.finalize_token) {
      return fail("upload_finalize_token_invalid");
    }
    if (!isSha(input.sha)) return fail("upload_sha_invalid");
    const now = Date.now();
    meta.state = "finalized";
    meta.finalized_sha = input.sha;
    meta.finalized_at = now;
    meta.retention_expires_at = now + FINALIZED_RETENTION_MS;
    meta.finalize_token = null;
    meta.finalize_lease_expires_at = null;
    delete meta.finalize_token_expires_at;
    await this.storage.put("meta", meta);
    // Arm retention cleanup before deleting chunks: if the object crashes
    // mid-delete, the alarm still reclaims meta and residual chunks.
    await this.setAlarm(meta.retention_expires_at);
    for (let sequence = 0; sequence < meta.next_sequence; sequence++) await this.storage.delete("chunk:" + sequence);
    return { ok: true, finalized_sha: input.sha, size: meta.total_size, idempotent: false };
  }

  async rollbackFinalizeLocked(input) {
    const loaded = await this.loadForOwner(input.owner);
    if (loaded.error) return loaded.error;
    const meta = loaded.meta;
    if (meta.state === "finalized") return fail("upload_already_finalized");
    if (meta.state !== "finalizing" || !meta.finalize_token || input.finalize_token !== meta.finalize_token) {
      return fail("upload_finalize_token_invalid");
    }
    // Same recovery as lease expiry: a rollback near/past the session TTL
    // must leave a usable open session, not one the alarm deletes at once.
    await this.recoverToOpen(meta, Date.now());
    return { ok: true, state: "open", received_size: meta.received_size, total_size: meta.total_size };
  }

  async fetch(request) {
    let input;
    try { input = await request.json(); } catch { return Response.json(fail("upload_request_invalid"), { status: 400 }); }
    try {
      const action = String(input.action || "");
      const result = action === "consume_nonce" ? await this.consumeNonce(input)
        : action === "start" ? await this.start(input)
        : action === "append" ? await this.append(input)
          : action === "prepare_finalize" ? await this.prepareFinalize(input)
            : action === "finalize" ? await this.finalize(input)
              : action === "rollback_finalize" ? await this.rollbackFinalize(input)
                : fail("upload_action_invalid");
      return Response.json(result, { status: result.ok ? 200 : 400 });
    } catch (error) {
      return Response.json(fail(String(error?.message || "upload_failed").slice(0, 120)), { status: 400 });
    }
  }

  async alarmLocked() {
    // The currently-fired alarm has been consumed; clear it before recomputing
    // the next deadline from the remaining nonce and session records.
    if (typeof this.storage.deleteAlarm === "function") await this.storage.deleteAlarm();
    const now = Date.now();
    const nonce = await this.storage.get("signed_nonce");
    let nonceAlarm = null;
    if (nonce) {
      nonceAlarm = nonce.expires_at + 2000;
      if (nonceAlarm <= now) {
        await this.storage.delete("signed_nonce");
        nonceAlarm = null;
      }
    }
    const meta = await this.storage.get("meta");
    if (!meta) {
      if (nonceAlarm !== null) await this.setAlarm(nonceAlarm);
      return;
    }
    if (meta.state === "finalized") {
      if (meta.retention_expires_at && meta.retention_expires_at <= now) await this.storage.deleteAll();
      else if (meta.retention_expires_at) await this.setAlarm(nonceAlarm === null ? meta.retention_expires_at : Math.min(nonceAlarm, meta.retention_expires_at));
      else if (nonceAlarm !== null) await this.setAlarm(nonceAlarm);
      return;
    }
    if (meta.state === "finalizing") {
      const leaseExpiresAt = this.leaseExpiresAt(meta);
      if (leaseExpiresAt > now) {
        await this.setAlarm(nonceAlarm === null ? leaseExpiresAt : Math.min(nonceAlarm, leaseExpiresAt));
        return;
      }
      // Lease expired: recover to open with a fresh full window; do not fall
      // through to the expires_at check, which may already be in the past.
      await this.recoverToOpen(meta, now);
      if (nonceAlarm !== null) await this.setAlarm(Math.min(nonceAlarm, meta.expires_at));
      return;
    }
    if (meta.expires_at <= now) await this.storage.deleteAll();
    else await this.setAlarm(nonceAlarm === null ? meta.expires_at : Math.min(nonceAlarm, meta.expires_at));
  }
}
