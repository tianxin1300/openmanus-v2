import test from "node:test";
import assert from "node:assert/strict";
import { api } from "../../frontend/js/api.mjs";

test("chat requests have a bounded lifetime so the composer always unlocks", async () => {
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;
  const conversationId = "chat-00000000-0000-4000-8000-000000000123";
  let requestOptions;
  globalThis.EventSource = undefined;
  globalThis.fetch = async (_url, options) => {
    requestOptions = options;
    return Response.json({ kind: "chat", threadId: conversationId, task: { messages: [] }, reply: "你好" });
  };
  try {
    const result = await api.chat("你好", "org/repo", null, { threadId: conversationId, conversationId, turnId: "00000000-0000-4000-8000-000000000123" });
    assert.equal(result.reply, "你好");
    assert.ok(requestOptions.signal instanceof AbortSignal);
    assert.equal(requestOptions.signal.aborted, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalEventSource === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = originalEventSource;
  }
});
