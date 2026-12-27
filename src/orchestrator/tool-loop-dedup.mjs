// Same-round folding + turn-scoped read-result cache for the tool loop.
// Identical calls in one model round execute once; identical read calls in
// later rounds of the same turn replay the cached result (no Ran row, no
// downstream call) until a write executes and invalidates the cache.
import { canonicalArgs } from "../workspace/exec-idempotency.mjs";

export { canonicalArgs };

function fnv1aHex(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

// Missing tool_call ids get a deterministic id (turn + round + index + call
// identity) instead of a random one, so retries correlate.
export function ensureCallIds(toolCalls, { turnId = "", round = 0 } = {}) {
  return (Array.isArray(toolCalls) ? toolCalls : []).map((call, index) => {
    const id = String(call?.id || "").trim();
    if (id) return call;
    const seed = [turnId || "turn", round, index, call?.name || "", canonicalArgs(call?.arguments ?? {})].join("\0");
    return { ...call, id: "tc-" + fnv1aHex(seed) };
  });
}

export function callDedupKey(call) {
  return String(call?.name || "").trim() + "\0" + canonicalArgs(call?.arguments ?? {});
}

// Fold exact duplicates within one round, preserving first-seen order.
// Returns [{ call, duplicates: [call...] }]; duplicates share the result.
export function foldToolCalls(toolCalls) {
  const groups = [];
  const byKey = new Map();
  for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
    const key = callDedupKey(call);
    const existing = byKey.get(key);
    if (existing) existing.duplicates.push(call);
    else {
      const group = { call, duplicates: [] };
      byKey.set(key, group);
      groups.push(group);
    }
  }
  return groups;
}

export class TurnReadCache {
  constructor() {
    this.entries = new Map();
    this.generation = 0;
  }
  key({ userId = "", repo = "", branch = "", tool = "", args = {} } = {}) {
    return [userId, repo, branch || "main", tool, canonicalArgs(args)].join("\0");
  }
  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    entry.hits += 1;
    return entry;
  }
  set(key, value) {
    this.entries.set(key, { ...value, hits: 0, generation: this.generation });
  }
  // Any write execution in the turn invalidates every cached read.
  invalidate() {
    this.entries.clear();
    this.generation += 1;
  }
  get size() { return this.entries.size; }
}
