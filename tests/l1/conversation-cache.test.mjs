import test from "node:test";
import assert from "node:assert/strict";
import { cacheConversationMessage, readConversationCache, syncConversationCache } from "../../frontend/js/conversation-cache.mjs";

function withStorage(run) {
  const previous = globalThis.localStorage, values = new Map();
  globalThis.localStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  try { return run(values); } finally { globalThis.localStorage = previous; }
}

test("only optimistic sends with turnId, threadId and repo write pending cache", () => withStorage((values) => {
  const id = "chat-123";
  // Restore/render writes and identity-less writes are refused.
  assert.equal(cacheConversationMessage({ id, repo: "owner/repo", message: { role: "user", content: "恢复渲染不应回写", at: "2026-12-27T00:00:00.000Z" } }), false);
  assert.equal(cacheConversationMessage({ repo: "owner/repo", message: { role: "user", content: "x", turnId: "t-1" } }), false);
  assert.equal(cacheConversationMessage({ id, message: { role: "user", content: "x", turnId: "t-1" } }), false);
  assert.equal(cacheConversationMessage({ id, repo: "owner/repo", message: { role: "user", content: "完整用户消息", turnId: "t-1", at: "2026-12-27T00:00:00.000Z" } }), true);
  // Same turn re-write dedupes instead of growing the cache.
  assert.equal(cacheConversationMessage({ id, repo: "owner/repo", message: { role: "user", content: "完整用户消息", turnId: "t-1", at: "2026-12-27T00:00:05.000Z" } }), true);
  const stored = JSON.parse(values.get("openmanus_chats_v2"));
  assert.equal(stored[0].id, id);
  assert.equal(stored[0].msgs.length, 1);
  assert.equal(stored[0].msgs[0].syncState, "pending");
  assert.equal(readConversationCache(id, "owner/repo").msgs[0].content, "完整用户消息");
  assert.equal(readConversationCache(id, "other/repo"), null);
}));

test("server sync replaces synced history while retaining only unsynced local messages", () => withStorage(() => {
  const id = "chat-456", repo = "owner/repo";
  cacheConversationMessage({ id, repo, message: { role: "user", content: "pending local message", turnId: "t-pending", at: "2026-12-27T00:00:02.000Z" } });
  syncConversationCache({ id, repo, messages: [{ role: "user", content: "server message", at: "2026-12-27T00:00:00.000Z" }, { role: "assistant", content: "server reply", at: "2026-12-27T00:00:01.000Z" }] });
  const messages = readConversationCache(id, repo).msgs;
  assert.deepEqual(messages.map((message) => message.content), ["server message", "server reply", "pending local message"]);
  assert.equal(messages[0].syncState, "synced");
  assert.notEqual(messages[2].syncState, "synced");
}));

test("local cache write failures return false when browser storage throws", () => {
  const previous = globalThis.localStorage;
  globalThis.localStorage = { getItem: () => null, setItem: () => { throw new DOMException("quota exceeded", "QuotaExceededError"); } };
  try {
    assert.equal(cacheConversationMessage({ id: "chat-fail", repo: "owner/repo", message: { role: "user", content: "cannot persist", turnId: "t-fail" } }), false);
    assert.equal(syncConversationCache({ id: "chat-fail", repo: "owner/repo", messages: [] }), false);
  } finally { globalThis.localStorage = previous; }
});

test("QuotaExceededError leaves the previous complete cache byte-for-byte readable", () => withStorage((values) => {
  const id = "chat-quota", repo = "owner/repo";
  assert.equal(cacheConversationMessage({ id, repo, message: { role: "user", content: "previous durable message", turnId: "t-prev", at: "2026-12-27T00:00:00.000Z" } }), true);
  const previousBytes = values.get("openmanus_chats_v2");
  assert.equal(typeof previousBytes, "string");

  const originalSetItem = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => { throw new DOMException("quota exceeded", "QuotaExceededError"); };
  try {
    assert.equal(cacheConversationMessage({ id, repo, message: { role: "user", content: "new message cannot fit", turnId: "t-new" } }), false);
    assert.equal(values.get("openmanus_chats_v2"), previousBytes);
    assert.deepEqual(readConversationCache(id, repo).msgs.map((message) => message.content), ["previous durable message"]);
  } finally { globalThis.localStorage.setItem = originalSetItem; }
}));

test("server sync reconciles optimistic messages by turn ID even when server timestamps differ", () => withStorage(() => {
  const id = "chat-789", repo = "owner/repo", turnId = "12345678-1234-4123-8123-123456789abc";
  cacheConversationMessage({ id, repo, message: { role: "user", content: "same turn", turnId, at: "2026-12-27T00:00:00.000Z" } });
  syncConversationCache({ id, repo, messages: [{ role: "user", content: "same turn", turnId, at: "2026-12-27T00:00:04.000Z" }] });
  const messages = readConversationCache(id, repo).msgs;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].syncState, "synced");
  assert.equal(messages[0].at, "2026-12-27T00:00:04.000Z");
}));

test("sync discards stock no-turnId pending duplicates and never fabricates at", () => withStorage((values) => {
  const id = "chat-stock", repo = "owner/repo";
  values.set("openmanus_chats_v2", JSON.stringify([{ id, repo, title: "", msgs: [
    { role: "user", content: "first", at: "2026-12-27T00:00:00.000Z", syncState: "synced" },
    { role: "user", content: "second", at: "2026-12-27T00:01:00.000Z", syncState: "pending" },
    { role: "user", content: "second", at: "2026-12-27T00:02:00.000Z", syncState: "pending" },
    { role: "assistant", content: "reply", syncState: "synced" },
  ] }]));
  // Read view is already deduped; sync persists the migration.
  assert.deepEqual(readConversationCache(id, repo).msgs.map((m) => m.content), ["first", "reply"]);
  syncConversationCache({ id, repo, messages: [
    { role: "assistant", content: "reply", seq: 2 },
    { role: "user", content: "first", seq: 1, at: "2026-12-27T00:00:00.000Z" },
  ] });
  const msgs = readConversationCache(id, repo).msgs;
  assert.deepEqual(msgs.map((m) => m.content), ["first", "reply"], "seq order, duplicates gone");
  assert.equal(msgs[1].at, undefined, "missing at stays missing");
  const again = JSON.parse(values.get("openmanus_chats_v2"))[0].msgs.length;
  syncConversationCache({ id, repo, messages: [
    { role: "user", content: "first", seq: 1, at: "2026-12-27T00:00:00.000Z" },
    { role: "assistant", content: "reply", seq: 2 },
  ] });
  assert.equal(JSON.parse(values.get("openmanus_chats_v2"))[0].msgs.length, again, "repeated sync does not grow cache");
}));
