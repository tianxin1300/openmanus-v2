import test from "node:test";
import assert from "node:assert/strict";
import { getProvider, PROVIDERS, DEFAULT_PROVIDER } from "../../src/providers/index.mjs";
import { safeErrorMessage } from "../../src/index.mjs";
import { OpenAICompatibleProvider } from "../../src/providers/openai-compatible.mjs";
import { GeminiProvider } from "../../src/providers/gemini.mjs";
import { AnthropicProvider } from "../../src/providers/anthropic.mjs";
test("provider registry routes supported brands to shared protocol adapters", () => {
  for (const name of ["openai", "deepseek", "qwen", "openrouter", "groq", "nvidia", "volcano", "zhipu", "huggingface"]) {
    assert.equal(PROVIDERS[name], "openai-compatible");
    assert.ok(getProvider({ PROVIDER: name, AI_API_KEY: "test-key" }) instanceof OpenAICompatibleProvider);
  }
  assert.ok(getProvider({ PROVIDER: "anthropic", AI_API_KEY: "test-key" }) instanceof AnthropicProvider);
  assert.ok(getProvider({ PROVIDER: "gemini", AI_API_KEY: "test-key" }) instanceof GeminiProvider);
});
test("Groq is the default because it is first in the live gateway work-provider order", () => {
  assert.equal(DEFAULT_PROVIDER, "groq");
  const provider = getProvider({ AI_API_KEY: "test-key" });
  assert.ok(provider instanceof OpenAICompatibleProvider);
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
  assert.equal(message, "upstream error included [redacted]");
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
    await assert.rejects(provider.complete([{ role: "user", content: "hello" }]), (error) => {
      assert.equal(error.message, "provider_network_error");
      assert.equal(error.message.includes(key), false);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});