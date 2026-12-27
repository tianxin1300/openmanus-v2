import test from "node:test";
import assert from "node:assert/strict";
import { clearTurnCaches, createTurn, instrumentEnv, nearLimit, rotationFor, runTurn, scrubEndpoints } from "../../src/shared/turn-budget.mjs";
import { clearStoredConversationId, storedConversationId, startNewConversation, withConversation } from "../../frontend/js/api.mjs";

test("stored conversation id is per-repo until a new conversation starts", () => {
  const first = startNewConversation("o/r");
  assert.equal(storedConversationId("o/r"), first);
  const otherRepo = startNewConversation("o/other");
  const second = startNewConversation("o/r");
  assert.notEqual(second, first);
  assert.equal(storedConversationId("o/r"), second);
  assert.equal(storedConversationId("o/other"), otherRepo);
});

test("tool list is cached and custom GitHub fetches are counted per turn", async () => {
  clearTurnCaches();
  let github = 0, mcp = 0;
  const counts = [];
  const env = {
    GITHUB_APP_FETCH: async () => { github += 1; return Response.json({ id: 1 }); },
    MY_GITHUB_MCP: { fetch: async () => { mcp += 1; return Response.json({ result: { tools: [{ name: "a" }] } }); } },
  };
  for (let i = 0; i < 3; i += 1) {
    const turn = createTurn(env);
    const counted = instrumentEnv(turn, env);
    await counted.GITHUB_APP_FETCH("https://api.github.com/app/installations/1");
    await counted.MY_GITHUB_MCP.fetch(new Request("https://x/mcp", { method: "POST", body: JSON.stringify({ id: i, method: "tools/list" }) }));
    counts.push([turn.external, turn.internal, turn.externalByKind.github_app || 0, turn.internalByKind.mcp || 0, turn.toolListCache?.status]);
  }
  assert.deepEqual([github, mcp], [3, 1]);
  assert.deepEqual(counts, [[1, 1, 1, 1, "miss"], [1, 0, 1, 0, "hit"], [1, 0, 1, 0, "hit"]]);
});

test("external calls are counted and model calls stop before the limit", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json({});
  const turn = createTurn({ SUBREQUEST_LIMIT_EXTERNAL: 12 });
  const call = () => fetch("https://h/chat/completions", { method: "POST", body: '{"model":"m"}' });
  await runTurn(turn, async () => {
    await call(); await call();
    assert.equal(nearLimit(turn), true);
    for (let i = 0; i < 7; i += 1) await call();
    await assert.rejects(call, /subrequest_budget_near_limit/);
  });
  assert.equal(turn.external, 9);
  assert.equal(turn.lastSuccessfulModel, "m");
  globalThis.fetch = real;
});

test("endpoint ids are hidden and successful retries do not expose transient 413 errors", () => {
  assert.ok(!scrubEndpoints('{"model":"ep-20260101000000-abcde"}').includes("ep-2026"));
  assert.deepEqual(rotationFor([{ model: "a", outcome: "413" }, { model: "b", outcome: "ok" }]), { from: "a", to: "b", reason: "已切换至可用模型" });
  assert.equal(rotationFor([{ model: "a", outcome: "413" }, { model: "a", outcome: "ok" }]), null);
});

test("a failed send keeps the conversation id for the retry", async () => {
  const sent = [], id = startNewConversation("o/retry"), options = { threadId: id, conversationId: id, turnId: "00000000-0000-4000-8000-000000000601" };
  const fail = async (payload) => { sent.push(payload.turnId); throw new Error("Load failed"); };
  await assert.rejects(withConversation("o/retry", null, options, fail));
  await assert.rejects(withConversation("o/retry", null, options, fail));
  assert.equal(sent[0], sent[1]);
});

test("send rejects missing and malformed conversation IDs before invoking the request", async () => {
  let invoked = false;
  await assert.rejects(
    withConversation("o/missing", null, {}, async () => { invoked = true; }),
    (error) => error.code === "conversation_id_required"
  );
  await assert.rejects(
    withConversation("o/invalid", null, { threadId: "chat-not-a-uuid" }, async () => { invoked = true; }),
    (error) => error.code === "conversation_id_invalid"
  );
  assert.equal(invoked, false);
});

test("conflicting conversationId and threadId are rejected before invoking the request", async () => {
  const first = startNewConversation("o/conflict");
  const second = "chat-00000000-0000-4000-8000-000000000999";
  let invoked = false;
  await assert.rejects(
    withConversation("o/conflict", null, { conversationId: first, threadId: second }, async () => { invoked = true; }),
    (error) => error.code === "conversation_id_invalid"
  );
  await assert.rejects(
    withConversation("o/conflict", null, { conversationId: first, threadId: "chat-invalid" }, async () => { invoked = true; }),
    (error) => error.code === "conversation_id_invalid"
  );
  assert.equal(invoked, false);
});

test("three consecutive sends remain in one conversation", async () => {
  const sent = [], id = startNewConversation("o/three");
  const send = async (payload) => { sent.push(payload.conversationId); return { threadId: payload.threadId }; };
  for (const n of [611, 612, 613]) await withConversation("o/three", null, { threadId: id, conversationId: id, turnId: "00000000-0000-4000-8000-000000000" + n }, send);
  assert.equal(new Set(sent).size, 1);
});

test("deleted conversation ids can be cleared without affecting other repositories", () => {
  const first = startNewConversation("o/clear");
  const other = startNewConversation("o/keep");
  clearStoredConversationId("o/clear");
  assert.equal(storedConversationId("o/clear"), null);
  assert.equal(storedConversationId("o/keep"), other);
  assert.notEqual(startNewConversation("o/clear"), first);
});

test("withConversation writes stored id only when the caller confirms it is still current", async () => {
  const id = startNewConversation("o/epoch");
  clearStoredConversationId("o/epoch");
  const send = async (payload) => ({ threadId: payload.threadId });
  await withConversation("o/epoch", null, { threadId: id, conversationId: id, turnId: "00000000-0000-4000-8000-000000000621" }, send);
  assert.equal(storedConversationId("o/epoch"), null, "no confirmation, no stored-id rewrite");
  await withConversation("o/epoch", null, { threadId: id, conversationId: id, turnId: "00000000-0000-4000-8000-000000000622", isCurrent: () => false }, send);
  assert.equal(storedConversationId("o/epoch"), null, "stale epoch must not rewrite stored id");
  await withConversation("o/epoch", null, { threadId: id, conversationId: id, turnId: "00000000-0000-4000-8000-000000000623", isCurrent: () => true }, send);
  assert.equal(storedConversationId("o/epoch"), id);
});

test("task continuation also requires a valid conversation ID before invoking the request", async () => {
  let invoked = false;
  await assert.rejects(
    withConversation("o/task", "work-task-1", {}, async () => { invoked = true; }),
    (error) => error.code === "conversation_id_required"
  );
  const id = startNewConversation("o/task-conflict");
  await assert.rejects(
    withConversation("o/task-conflict", "work-task-2", { conversationId: id, threadId: "chat-00000000-0000-4000-8000-000000000999" }, async () => { invoked = true; }),
    (error) => error.code === "conversation_id_invalid"
  );
  assert.equal(invoked, false);
});
