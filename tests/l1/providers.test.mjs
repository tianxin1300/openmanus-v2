import test from "node:test";
import assert from "node:assert/strict";
import { getProvider, PROVIDERS, DEFAULT_PROVIDER } from "../../src/providers/index.mjs";
import { safeErrorMessage } from "../../src/index.mjs";
import { OpenAICompatibleProvider } from "../../src/providers/openai-compatible.mjs";
import { GeminiProvider } from "../../src/providers/gemini.mjs";
import { AnthropicProvider } from "../../src/providers/anthropic.mjs";
import { ResilientProvider } from "../../src/providers/router.mjs";
test("provider registry routes supported brands to shared protocol adapters", () => {
  for (const name of ["openai", "deepseek", "qwen", "openrouter", "groq", "nvidia", "volcano", "zhipu", "huggingface"]) {
    assert.equal(PROVIDERS[name], "openai-compatible");
    // Even a single key goes through ResilientProvider so streaming,
    // stickiness and negative-cache apply; no bare-client short-circuit.
    const provider = getProvider({ PROVIDER: name, AI_API_KEY: "test-key" });
    assert.ok(provider instanceof ResilientProvider);
    assert.equal(provider.provider, name);
  }
  assert.equal(getProvider({ PROVIDER: "anthropic", AI_API_KEY: "test-key" }).provider, "anthropic");
  assert.equal(getProvider({ PROVIDER: "gemini", AI_API_KEY: "test-key" }).provider, "gemini");
});
test("Groq is the default because it is first in the live gateway work-provider order", () => {
  assert.equal(DEFAULT_PROVIDER, "groq");
  const provider = getProvider({ AI_API_KEY: "test-key" });
  assert.ok(provider instanceof ResilientProvider);
  assert.equal(provider.provider, "groq");
  assert.equal(provider.model, "openai/gpt-oss-120b");
});
test("provider selection fails clearly when its generic key is missing", () => {
  assert.throws(() => getProvider({ PROVIDER: "anthropic" }), /provider_key_missing:anthropic:AI_API_KEY_required/);
  assert.throws(() => getProvider({ PROVIDER: "openrouter", AI_API_KEY: " " }), /provider_key_missing:openrouter:AI_API_KEY_required/);
});
test("unknown provider fails closed without falling back to a different vendor", () => {
  assert.throws(() => getProvider({ PROVIDER: "coze", AI_API_KEY: "test-key" }), /provider_unsupported:coze/);
});
test("serialized HTTP errors redact provider credentials", () => {
  const key = "credential-canary-do-not-leak";
  const message = safeErrorMessage(new Error("upstream error included " + key), { AI_API_KEY: key });
  assert.equal(message.includes(key), false);
  assert.equal(message.includes("upstream"), false, "raw upstream text never reaches the user copy");
});
test("provider HTTP and network errors never include credential or upstream response body", async () => {
  const originalFetch = globalThis.fetch;
  const key = "credential-canary-do-not-leak";
  try {
    globalThis.fetch = async () => new Response("upstream echoed " + key, { status: 401 });
    const provider = getProvider({ PROVIDER: "groq", AI_API_KEY: key });
    await assert.rejects(provider.complete([{ role: "user", content: "hello" }]), (error) => {
      assert.equal(error.message, "provider_http_401");
      assert.equal(error.message.includes(key), false);
      return true;
    });
    globalThis.fetch = async () => { throw new Error("network failure " + key); };
    // The 401 above negative-cached groq key 0 for this isolate; use a fresh
    // provider for the network-error leg.
    const networkProvider = getProvider({ PROVIDER: "deepseek", AI_API_KEY: key });
    await assert.rejects(networkProvider.complete([{ role: "user", content: "hello" }]), (error) => {
      assert.equal(error.message, "provider_network_error");
      assert.equal(error.message.includes(key), false);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function sseResponse(frames) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) { for (const frame of frames) controller.enqueue(encoder.encode(frame)); controller.close(); },
  }), { headers: { "content-type": "text/event-stream" } });
}

test("OpenAI-compatible streaming emits text deltas and assembles tool-call arguments", async () => {
  const originalFetch = globalThis.fetch, seen = [];
  try {
    globalThis.fetch = async () => sseResponse([
      'data: {"choices":[{"delta":{"content":"分支 "},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"main"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"workspace_exec","arguments":"{\\"commands\\":["}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"git status\\"]}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: [DONE]\n\n',
    ]);
    const provider = new OpenAICompatibleProvider("groq", "test-key", "test-model");
    const detail = await provider.completeStreamDetailed([{ role: "user", content: "检查分支" }], { tools: [{ name: "workspace_exec", inputSchema: { type: "object" } }], onToken: (part) => seen.push(part) });
    assert.equal(detail.text, "分支 main");
    assert.deepEqual(seen, ["分支 ", "main"]);
    assert.equal(detail.tool_calls[0].name, "workspace_exec");
    assert.deepEqual(detail.tool_calls[0].arguments, { commands: ["git status"] });
  } finally { globalThis.fetch = originalFetch; }
});

test("Anthropic and Gemini streaming adapters forward incremental text", async () => {
  const originalFetch = globalThis.fetch;
  try {
    const seenAnthropic = [];
    globalThis.fetch = async () => sseResponse([
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]);
    const anthropic = await new AnthropicProvider("test-key").completeStreamDetailed([{ role: "user", content: "hi" }], { onToken: (part) => seenAnthropic.push(part) });
    assert.equal(anthropic.text, "Hello");
    assert.deepEqual(seenAnthropic, ["Hello"]);

    const seenGemini = [];
    globalThis.fetch = async () => sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"Bonjour"}]},"finishReason":null}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":" !"}]},"finishReason":"STOP"}]}\n\n',
    ]);
    const gemini = await new GeminiProvider("test-key").completeStreamDetailed([{ role: "user", content: "hi" }], { onToken: (part) => seenGemini.push(part) });
    assert.equal(gemini.text, "Bonjour !");
    assert.deepEqual(seenGemini, ["Bonjour", " !"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("stream interruption after visible output stops provider failover to prevent duplicated text", async () => {
  let fallbackCalled = false;
  const provider = new ResilientProvider([
    { provider: "first", models: ["one"], keys: ["k1"], createClient: () => ({ completeStreamDetailed: async (_messages, options) => { await options.onToken("partial"); throw new Error("provider_network_error"); } }) },
    { provider: "second", models: ["two"], keys: ["k2"], createClient: () => ({ completeStreamDetailed: async () => { fallbackCalled = true; return { text: "duplicate" }; } }) },
  ]);
  await assert.rejects(provider.completeDetailed([{ role: "user", content: "hi" }], { onToken: async () => {} }), (error) => error.partialStream === true);
  assert.equal(fallbackCalled, false);
});

test("api.chat opens the event stream before the POST, then streams deltas until the response completes", async () => {
  const { api } = await import("../../frontend/js/api.mjs");
  const originalFetch = globalThis.fetch, originalSource = globalThis.EventSource;
  const id = "chat-70a25190-0567-4c90-a5ad-d4b7ab27423f";
  let requestStarted = false, source;
  const seen = [];
  globalThis.fetch = async () => {
    assert.ok(source, "EventSource must open before the chat POST is issued");
    await new Promise(resolve => setTimeout(resolve, 20));
    return new Response(JSON.stringify({ reply: "complete", threadId: id, task: { messages: [] } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  globalThis.EventSource = class {
    constructor(url) { assert.equal(requestStarted, true, "onRequestStart fires before stream open"); assert.match(url, /\/api\/tasks\/chat-/); assert.match(url, /after=7/); source = this; this.listeners = {}; }
    addEventListener(type, fn) { this.listeners[type] = fn; if (type === "task") setTimeout(() => fn({ data: JSON.stringify({ seq: 1, type: "assistant.delta", data: { text: "partial" } }) }), 2); }
    close() { this.closed = true; }
  };
  try {
    const result = await api.chat("hi", "tianxin1300/openmanus-v2", null, {
      threadId: id, conversationId: id, turnId: "00000000-0000-4000-8000-000000000127", afterSeq: 7,
      onRequestStart: () => { requestStarted = true; },
      onStreamEvent: event => seen.push(event.data.text),
    });
    assert.equal(result.reply, "complete");
    assert.deepEqual(seen, ["partial"]);
    assert.equal(source.closed, true);
  } finally { globalThis.fetch = originalFetch; globalThis.EventSource = originalSource; }
});
