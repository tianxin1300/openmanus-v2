export const MAX_BLOB_BYTES = 20 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 32 * 1024;
export const UPLOAD_TTL_MS = 15 * 60 * 1000;
// Chunks may be smaller than MAX_CHUNK_BYTES (e.g. UTF-8 boundary splits), so the
// sequence count is bounded separately instead of by ceil(total_size / MAX_CHUNK_BYTES).
export const MAX_CHUNKS = 8192;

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
    const value = await storage.get("chunk:" + sequence, "arrayBuffer");
    if (!value) throw new Error("upload_chunk_missing:" + sequence);
    parts.push(new Uint8Array(value));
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

export class BlobUploadSession {
  constructor(state) {
    this.state = state;
    this.storage = state.storage;
  }

  async load(owner) {
    const meta = await this.storage.get("meta");
    if (!meta) throw new Error("upload_not_found");
    if (meta.expires_at <= Date.now() && !meta.finalized_sha) {
      await this.state.storage.deleteAll();
      throw new Error("upload_expired");
    }
    if (meta.owner !== owner) throw new Error("upload_owner_mismatch");
    return meta;
  }

  // Owner mismatch is a normal rejection result; expiry/not-found stay thrown so
  // callers cannot confuse a dead session with a merely unauthorized one.
  async loadForOwner(owner) {
    try {
      return { meta: await this.load(owner) };
    } catch (error) {
      if (error?.message === "upload_owner_mismatch") return { error: fail("upload_owner_mismatch") };
      throw error;
    }
  }

  async start(input) {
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
      finalized_sha: null,
    };
    await this.storage.put("meta", meta);
    if (typeof this.state.storage.setAlarm === "function") await this.state.storage.setAlarm(meta.expires_at);
    return { ok: true, total_size: totalSize, max_chunk_size: MAX_CHUNK_BYTES, expires_at: meta.expires_at };
  }

  async append(input) {
    const loaded = await this.loadForOwner(input.owner);
    if (loaded.error) return loaded.error;
    const meta = loaded.meta;
    if (meta.finalized_sha) return fail("upload_already_finalized");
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

  async prepareFinalize(input) {
    const loaded = await this.loadForOwner(input.owner);
    if (loaded.error) return loaded.error;
    const meta = loaded.meta;
    if (meta.finalized_sha) return { ok: true, finalized_sha: meta.finalized_sha, size: meta.total_size, idempotent: true };
    if (meta.received_size !== meta.total_size || meta.next_sequence < 1) return fail("upload_missing_chunks");
    let bytes;
    try { bytes = await readBytes(this.storage, meta); } catch (error) { return fail(error.message); }
    if (bytes.byteLength !== meta.total_size) return fail("upload_size_mismatch");
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    return { ok: true, content_b64: btoa(binary), size: bytes.byteLength, repo: meta.repo, purpose: meta.purpose, expected_sha: await gitBlobSha(bytes) };
  }

  async finalize(input) {
    const loaded = await this.loadForOwner(input.owner);
    if (loaded.error) return loaded.error;
    const meta = loaded.meta;
    if (!isSha(input.sha)) return fail("upload_sha_invalid");
    if (meta.finalized_sha) return meta.finalized_sha === input.sha
      ? { ok: true, finalized_sha: meta.finalized_sha, size: meta.total_size, idempotent: true }
      : fail("upload_finalize_sha_conflict");
    if (meta.received_size !== meta.total_size || meta.next_sequence < 1) return fail("upload_missing_chunks");
    meta.finalized_sha = input.sha;
    await this.storage.put("meta", meta);
    for (let sequence = 0; sequence < meta.next_sequence; sequence++) await this.storage.delete("chunk:" + sequence);
    return { ok: true, finalized_sha: input.sha, size: meta.total_size, idempotent: false };
  }

  async fetch(request) {
    let input;
    try { input = await request.json(); } catch { return Response.json(fail("upload_request_invalid"), { status: 400 }); }
    try {
      const action = String(input.action || "");
      const result = action === "start" ? await this.start(input)
        : action === "append" ? await this.append(input)
          : action === "prepare_finalize" ? await this.prepareFinalize(input)
            : action === "finalize" ? await this.finalize(input)
              : fail("upload_action_invalid");
      return Response.json(result, { status: result.ok ? 200 : 400 });
    } catch (error) {
      return Response.json(fail(String(error?.message || "upload_failed").slice(0, 120)), { status: 400 });
    }
  }

  async alarm() {
    const meta = await this.storage.get("meta");
    if (meta && !meta.finalized_sha && meta.expires_at <= Date.now()) await this.storage.deleteAll();
  }
}
