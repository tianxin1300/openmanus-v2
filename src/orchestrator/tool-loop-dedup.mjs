// Same-round folding for the tool loop. Identical calls inside one model
// round execute once and each duplicate id gets its own deduplicated result
// and summary row. There is deliberately no cross-round or cross-turn read
// cache: a repeated read in a later round or a later user turn executes
// again for real, so an answer never comes from a replayed result.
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

