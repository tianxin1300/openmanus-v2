// Local conversation cache, kept strictly separate from rendering.
//
// Restoring/rendering messages never writes here. The only pending write is
// the optimistic user send, which always carries its turnId plus the owning
// threadId and repo. Server sync replaces synced history and discards any
// pending entry without a turnId (stock duplicates left by the old
// restore-rewrite bug) as well as exact duplicates.

import { sortMessagesBySeq } from "./conversation-switch.mjs";

const STORAGE_KEY = "openmanus_chats_v2";

function readAll() {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(value) ? value.filter((item) => item && typeof item.id === "string" && Array.isArray(item.msgs)) : [];
  } catch {
    return [];
  }
}

function writeAll(items) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(items)); return true; }
  catch { return false; }
}

function messageKey(message) {
  if (message?.turnId) return ["turn", message.turnId, message.role || ""].join("\u0000");
  if (Number.isFinite(message?.seq)) return ["seq", message.seq, message.role || "", message.content ?? message.text ?? ""].join("\u0000");
  return ["legacy", message?.role || "", message?.content ?? message?.text ?? "", message?.at || ""].join("\u0000");
}

// Never fabricate a timestamp: a message without `at` stays without one.
function normalizeMessage(message, syncState = "pending") {
  if (!message || typeof message !== "object" || typeof (message.content ?? message.text) !== "string") return null;
  const normalized = { ...message, content: message.content ?? message.text, syncState: message.syncState || syncState };
  if (!normalized.at) delete normalized.at;
  return normalized;
}

// Drop pending entries that carry no turnId (they can only be stock
// duplicates from restore-time rewrites) and collapse exact duplicates.
function cleanMessages(messages) {
  const seen = new Set();
  const cleaned = [];
  for (const raw of messages || []) {
    const message = normalizeMessage(raw);
    if (!message) continue;
    if (message.syncState !== "synced" && !message.turnId) continue;
    const key = messageKey(message);
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(message);
  }
  return cleaned;
}

export function readConversationCache(id, repo = "") {
  if (!id) return null;
  const item = readAll().find((entry) => entry.id === id && (entry.repo || "") === (repo || ""));
  if (!item) return null;
  return { ...item, msgs: cleanMessages(item.msgs) };
}

// Optimistic-send write only: requires the owning threadId, repo and the
// send's turnId, so a late callback can never poison another conversation.
export function cacheConversationMessage({ id, repo = "", message }) {
  if (!id || !repo || !message?.turnId) return false;
  const normalized = normalizeMessage({ ...message, syncState: "pending" });
  if (!normalized) return false;
  const items = readAll();
  const index = items.findIndex((item) => item.id === id && (item.repo || "") === repo);
  const current = index >= 0 ? items[index] : { id, repo, title: "", msgs: [], updatedAt: null };
  current.msgs = cleanMessages(current.msgs);
  if (!current.msgs.some((item) => messageKey(item) === messageKey(normalized))) current.msgs = [...current.msgs, normalized];
  if (!current.title && normalized.role === "user") current.title = normalized.content.slice(0, 80);
  if (normalized.at) current.updatedAt = normalized.at;
  if (index >= 0) items[index] = current; else items.unshift(current);
  return writeAll(items);
}

export function syncConversationCache({ id, repo = "", messages }) {
  if (!id || !repo || !Array.isArray(messages)) return false;
  const items = readAll();
  const index = items.findIndex((item) => item.id === id && (item.repo || "") === repo);
  const current = index >= 0 ? items[index] : { id, repo, title: "", msgs: [], updatedAt: null };
  const serverMessages = cleanMessages(
    messages.map((message) => normalizeMessage(message, "synced")).filter(Boolean).map((message) => ({ ...message, syncState: "synced" })),
  );
  const serverKeys = new Set(serverMessages.map(messageKey));
  const pending = cleanMessages(current.msgs).filter((message) => message.syncState !== "synced" && !serverKeys.has(messageKey(message)));
  // Server order (seq order as delivered) first, then still-pending sends in
  // their original order. No `at` sorting anywhere.
  current.msgs = [...sortMessagesBySeq(serverMessages), ...pending];
  const firstUser = current.msgs.find((message) => message.role === "user");
  current.title = current.title || firstUser?.content?.slice(0, 80) || "";
  current.updatedAt = current.msgs.at(-1)?.at || current.updatedAt || null;
  if (index >= 0) items[index] = current; else items.unshift(current);
  return writeAll(items);
}
