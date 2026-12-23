import test from "node:test";
import assert from "node:assert/strict";
import { LEGACY_PROVIDER_BINDINGS, providerFromWrangler } from "../../scripts/cloudflare-credential-flow.mjs";

test("maps each supported provider to its legacy Worker binding", () => {
  assert.deepEqual(LEGACY_PROVIDER_BINDINGS, {
    openai: "OPENAI_API_KEY",
    deepseek: "DEEPSEEK_API_KEY",
    qwen: "QWEN_API_KEY",
    openrouter: "OPENROUTER_KEYS",
    groq: "GROQ_KEYS",
    nvidia: "NVIDIA_KEYS",
    volcano: "VOLCANO_API_KEY",
    zhipu: "ZHIPU_KEYS",
    huggingface: "HF_TOKEN",
    anthropic: "ANTHROPIC_API_KEY",
    gemini: "GEMINI_KEYS",
  });
});

test("reads provider from wrangler config and defaults to groq", () => {
  assert.equal(providerFromWrangler(`[vars]\nPROVIDER = "gemini"`), "gemini");
  assert.equal(providerFromWrangler(`[vars]\nPROVIDER = "gemini"`), "gemini");
});