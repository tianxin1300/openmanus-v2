import test from "node:test";
import assert from "node:assert/strict";
import { getProvider, PROVIDERS, DEFAULT_PROVIDER } from "../../src/providers/index.mjs";
import { OpenAICompatibleProvider } from "../../src/providers/openai-compatible.mjs";
import { GeminiProvider } from "../../src/providers/gemini.mjs";
import { AnthropicProvider } from "../../src/providers/anthropic.mjs";
test("provider registry routes every supported brand to its shared protocol adapter", () => {
  for (const name of ["openai", "deepseek", "qwen", "openrouter", "groq", "nvidia", "volcano", "zhipu", "github-models", "huggingface"]) {
    assert.equal(PROVIDERS[name], "openai-compatible");
    assert.ok(getProvider({ PROVIDER: name, AI_API_KEY: "test-key" }) instanceof OpenAICompatibleProvider);
  }
  assert.ok(getProvider({ PROVIDER: "anthropic", AI_API_KEY: "test-key" }) instanceof AnthropicProvider);
  assert.ok(getProvider({ PROVIDER: "gemini", AI_API_KEY: "test-key" }) instanceof GeminiProvider);
});
test("Gemini is the default provider selected from the existing credential inventory", () => {
  assert.equal(DEFAULT_PROVIDER, "gemini");
  assert.ok(getProvider({ AI_API_KEY: "test-key" }) instanceof GeminiProvider);
});
test("provider selection fails clearly when its generic key is missing", () => {
  for (const name of Object.keys(PROVIDERS)) {
    assert.throws(() => getProvider({ PROVIDER: name }), new RegExp("provider_key_missing:" + name + ":AI_API_KEY_required"));
  }
});
test("unknown provider fails closed without falling back to a different vendor", () => {
  assert.throws(() => getProvider({ PROVIDER: "coze", AI_API_KEY: "test-key" }), /provider_unsupported:coze/);
});
test("each adapter uses its native protocol and keeps its key out of returned content", async () => {
  const originalFetch = globalThis.fetch;
  const key = "credential-canary-do-not-leak";
  const calls = [];
  try {
    globalThis.fetch = async (url, options) => {
      calls.push({ url: String(url), options });
      if (String(url).includes("generativelanguage.googleapis.com")) {
        return Response.json({ candidates: [{ content: { parts: [{ text: "{\"kind\":\"chat\"}" }] } }] });
      }
      if (String(url).includes("anthropic.com")) {
        return Response.json({ content: [{ type: "text", text: "{\"kind\":\"chat\"}" }] });
      }
      return Response.json({ choices: [{ message: { content: "{\"kind\":\"chat\"}" } }] });
    };
    for (const provider of ["openai", "gemini", "anthropic"]) {
      const adapter = getProvider({ PROVIDER: provider, AI_API_KEY: key });
      const output = await adapter.complete([{ role: "system", content: "Return JSON" }, { role: "user", content: "hello" }]);
      assert.equal(output, "{\"kind\":\"chat\"}");
      assert.equal(output.includes(key), false);
    }
    assert.match(calls[0].url, /api.openai.com\/v1\/chat\/completions$/);
    assert.equal(calls[0].options.headers.authorization, "Bearer " + key);
    assert.match(calls[1].url, /generativelanguage.googleapis.com/);
    assert.equal(calls[1].options.headers["x-goog-api-key"], key);
    assert.match(calls[2].url, /api.anthropic.com\/v1\/messages$/);
    assert.equal(calls[2].options.headers["x-api-key"], key);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("provider HTTP and network errors never include credential or response body", async () => {
  const originalFetch = globalThis.fetch;
  const key = "credential-canary-do-not-leak";
  try {
    globalThis.fetch = async () => new Response("upstream echoed " + key, { status: 401 });
    for (const provider of ["openai", "gemini", "anthropic"]) {
      const adapter = getProvider({ PROVIDER: provider, AI_API_KEY: key });
      await assert.rejects(adapter.complete([{ role: "user", content: "hello" }]), (error) => {
        assert.equal(error.message, "provider_http_401");
        assert.equal(error.message.includes(key), false);
        assert.equal(error.message.includes("upstream echoed"), false);
        return true;
      });
    }
    globalThis.fetch = async () => { throw new Error("network failure " + key); };
    const adapter = getProvider({ PROVIDER: "openai", AI_API_KEY: key });
    await assert.rejects(adapter.complete([{ role: "user", content: "hello" }]), (error) => {
      assert.equal(error.message, "provider_network_error");
      assert.equal(error.message.includes(key), false);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
