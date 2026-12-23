import { AnthropicProvider } from "./anthropic.mjs";
import { GeminiProvider } from "./gemini.mjs";
import { OpenAICompatibleProvider } from "./openai-compatible.mjs";
const COMPATIBLE = new Set(["openai", "deepseek", "qwen", "openrouter", "groq", "nvidia", "volcano", "zhipu", "github-models", "huggingface"]);
const DEFAULT_PROVIDER = "gemini";
export const PROVIDERS = Object.freeze({
  openai: "openai-compatible",
  deepseek: "openai-compatible",
  qwen: "openai-compatible",
  openrouter: "openai-compatible",
  groq: "openai-compatible",
  nvidia: "openai-compatible",
  volcano: "openai-compatible",
  zhipu: "openai-compatible",
  "github-models": "openai-compatible",
  huggingface: "openai-compatible",
  anthropic: "anthropic",
  gemini: "gemini",
});
export function getProvider(env = {}) {
  const provider = String(env.PROVIDER || DEFAULT_PROVIDER).trim().toLowerCase();
  if (!Object.hasOwn(PROVIDERS, provider)) throw new Error("provider_unsupported:" + provider);
  if (typeof env.AI_API_KEY !== "string" || !env.AI_API_KEY.trim()) {
    throw new Error("provider_key_missing:" + provider + ":AI_API_KEY_required");
  }
  const model = typeof env.AI_MODEL === "string" && env.AI_MODEL.trim() ? env.AI_MODEL.trim() : undefined;
  if (COMPATIBLE.has(provider)) return new OpenAICompatibleProvider(provider, env.AI_API_KEY, model);
  if (provider === "anthropic") return new AnthropicProvider(env.AI_API_KEY, model);
  return new GeminiProvider(env.AI_API_KEY, model);
}
export { DEFAULT_PROVIDER };
