import test from "node:test";
import assert from "node:assert/strict";
import { cacheConversationMessage, readConversationCache, syncConversationCache } from "../../frontend/js/conversation-cache.mjs";

function withStorage(run) {
  const previous = globalThis.localStorage, values = new Map();
  globalThis.localStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  try { return run(values); } finally { globalThis.localStorage = previous; }
}

test("complete chat messages are cached under the legacy openmanus_chats_v2 collection key", () => withStorage((values) => {
  const id = "chat-123";
  assert.equal(cacheConversationMessage({ id, repo: "owner/repo", message: { role: "user", content: "完整用户消息", at: "2026-12-27T00:00:00.000Z" } }), true);
  assert.equal(cacheConversationMessage({ id, repo: "owner/repo", message: { role: "assistant", content: "完整模型回复", meta: { modelUsed: { provider: "groq", model: "model-x" } }, at: "2026-12-27T00:00:01.000Z" } }), true);
  const stored = JSON.parse(values.get("openmanus_chats_v2"));
  assert.equal(stored[0].id, id);
  assert.equal(stored[0].msgs.length, 2);
  assert.equal(stored[0].msgs[1].meta.modelUsed.provider, "groq");
  assert.equal(readConversationCache(id, "owner/repo").msgs[0].content, "完整用户消息");
}));

test("server sync replaces synced history while retaining only unsynced local messages", () => withStorage(() => {
  const id = "chat-456", repo = "owner/repo";
  cacheConversationMessage({ id, repo, message: { role: "user", content: "server message", at: "2026-12-27T00:00:00.000Z" } });
  cacheConversationMessage({ id, repo, message: { role: "user", content: "pending local message", at: "2026-12-27T00:00:02.000Z" } });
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
    assert.equal(cacheConversationMessage({ id: "chat-fail", repo: "owner/repo", message: { role: "user", content: "cannot persist" } }), false);
    assert.equal(syncConversationCache({ id: "chat-fail", repo: "owner/repo", messages: [] }), false);
  } finally { globalThis.localStorage = previous; }
});

test("QuotaExceededError leaves the previous complete cache byte-for-byte readable", () => withStorage((values) => {
  const id = "chat-quota", repo = "owner/repo";
  assert.equal(cacheConversationMessage({ id, repo, message: { role: "user", content: "previous durable message", at: "2026-12-27T00:00:00.000Z" } }), true);
  const previousBytes = values.get("openmanus_chats_v2");
  assert.equal(typeof previousBytes, "string");

  const originalSetItem = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => { throw new DOMException("quota exceeded", "QuotaExceededError"); };
  try {
    assert.equal(cacheConversationMessage({ id, repo, message: { role: "assistant", content: "new message cannot fit" } }), false);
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
