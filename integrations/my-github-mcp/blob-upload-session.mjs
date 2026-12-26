export const MAX_BLOB_BYTES = 20 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 32 * 1024;
export const UPLOAD_TTL_MS = 15 * 60 * 1000;

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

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
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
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
    const meta = await this.load(input.owner);
    if (meta.finalized_sha) return fail("upload_already_finalized");
    const sequence = Number(input.sequence);
    if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= Math.ceil(meta.total_size / MAX_CHUNK_BYTES)) return fail("upload_sequence_invalid");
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
    const meta = await this.load(input.owner);
    if (meta.finalized_sha) return { ok: true, finalized_sha: meta.finalized_sha, size: meta.total_size, idempotent: true };
    if (meta.received_size !== meta.total_size) return fail("upload_missing_chunks");
    const expected = Math.ceil(meta.total_size / MAX_CHUNK_BYTES);
    if (meta.next_sequence !== expected) return fail("upload_missing_chunks");
    const bytes = await readBytes(this.storage, meta);
    if (bytes.byteLength !== meta.total_size) return fail("upload_size_mismatch");
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    return { ok: true, content_b64: btoa(binary), size: bytes.byteLength, repo: meta.repo, purpose: meta.purpose };
  }

  async finalize(input) {
    const meta = await this.load(input.owner);
    if (!isSha(input.sha)) return fail("upload_sha_invalid");
    if (meta.finalized_sha) return meta.finalized_sha === input.sha
      ? { ok: true, finalized_sha: meta.finalized_sha, size: meta.total_size, idempotent: true }
      : fail("upload_finalize_sha_conflict");
    if (meta.received_size !== meta.total_size || meta.next_sequence !== Math.ceil(meta.total_size / MAX_CHUNK_BYTES)) return fail("upload_missing_chunks");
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
