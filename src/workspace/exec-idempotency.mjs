// Deterministic execution idempotency: keys are derived from turn + tool
// call identity, never random, so a re-sent call replays instead of re-running.

export function canonicalArgs(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value.trim());
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalArgs).join(",") + "]";
  if (typeof value === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalArgs(value[k])).join(",") + "}";
  }
  return JSON.stringify(String(value));
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? "")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// turnId + toolCallId -> { idempotencyKey, requestId }. requestId keeps the
// historical ^mcp-[0-9a-f]{48}$ shape the relay/DO already validate.
export async function deriveExecKeys({ turnId = "", toolCallId = "" } = {}) {
  const digest = await sha256Hex("workspace-exec\0" + String(turnId || "") + "\0" + String(toolCallId || ""));
  return { idempotencyKey: "exec-" + digest.slice(0, 48), requestId: "mcp-" + digest.slice(16, 64) };
}

export async function requestIdForIdempotencyKey(idempotencyKey) {
  const digest = await sha256Hex("workspace-exec-request\0" + String(idempotencyKey || ""));
  return "mcp-" + digest.slice(0, 48);
}

export async function argsFingerprint(value) {
  return sha256Hex(canonicalArgs(value));
}

// In-process registry: same key + same args waits for / replays the original
// terminal result; same key + different args is a 409 conflict. This covers
// same-isolate retries; the DO single-slot covers cross-isolate pending (see
// executor alreadyStarted handling). Completed entries are bounded.
export class ExecIdempotencyRegistry {
  constructor(limit = 256) {
    this.limit = limit;
    this.entries = new Map();
  }
  clear() { this.entries.clear(); }
  async run(key, fingerprint, fn) {
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return { conflict: true, result: null, replayed: false };
      const result = await existing.promise;
      return { conflict: false, result, replayed: true };
    }
    const entry = { fingerprint, settled: false, promise: null };
    entry.promise = (async () => {
      try {
        const result = await fn();
        entry.settled = true;
        return result;
      } catch (err) {
        // Unknown outcome: do not pin the key to a thrown attempt.
        if (this.entries.get(key) === entry) this.entries.delete(key);
        throw err;
      }
    })();
    this.entries.set(key, entry);
    while (this.entries.size > this.limit) {
      const oldest = [...this.entries].find(([, e]) => e.settled);
      if (!oldest) break;
      this.entries.delete(oldest[0]);
    }
    const result = await entry.promise;
    return { conflict: false, result, replayed: false };
  }
}
