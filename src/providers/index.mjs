import { AnthropicProvider } from "./anthropic.mjs";
import { GeminiProvider } from "./gemini.mjs";
import { OpenAICompatibleProvider } from "./openai-compatible.mjs";
import { PROVIDER_KEY_ENV_NAMES, parseKeys } from "./keys.mjs";
import { ResilientProvider } from "./router.mjs";

const COMPATIBLE = new Set([
  "openai",
  "deepseek",
  "qwen",
  "openrouter",
  "groq",
  "nvidia",
  "volcano",
  "zhipu",
  "huggingface",
]);

const DEFAULT_PROVIDER = "groq";

const FAILOVER_ORDER = Object.freeze([
  "groq",
  "openrouter",
  "gemini",
  "zhipu",
  "nvidia",
  "volcano",
  "deepseek",
  "qwen",
  "openai",
  "huggingface",
  "anthropic",
]);

export const LONGDOC_FAILOVER_ORDER = Object.freeze([
  "openrouter",
  "groq",
  "gemini",
  "nvidia",
  "zhipu",
  "volcano",
  "deepseek",
  "qwen",
  "openai",
  "huggingface",
  "anthropic",
]);

const MODEL_CANDIDATES = Object.freeze({
  groq: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
  // Paid/stable first: :free models 429 on upstream congestion and daily
  // caps, so they are a last resort, not the front door.
  openrouter: ["openai/gpt-4o-mini", "z-ai/glm-5.3:free"],
  // gemini-2.5-flash / 2.0-flash are shut down upstream (404).
  gemini: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
  zhipu: ["glm-4.7-flash", "glm-5.4", "glm-4.5"],
  // meta/llama-3.3-70b-instruct is EOL on hosted NIM (410);
  // nemotron-3-ultra-550b 404s for this key. Fast models first so the
  // first-token budget has a chance.
  nvidia: ["nvidia/nemotron-3.5-lightning-30b-a3b", "openai/gpt-oss-20b", "moonshotai/kimi-k3.1-pro"],
  volcano: ["doubao-seed-1.6-flash", "doubao-seed-1-6-251015"],
  deepseek: ["deepseek-chat"],
  qwen: ["qwen-plus"],
  openai: ["gpt-4.1-mini"],
  huggingface: ["openai/gpt-oss-120b"],
  anthropic: ["claude-3-5-haiku-latest"],
});

const LONGDOC_MODEL_CANDIDATES = Object.freeze({
  openrouter: ["openai/gpt-4o-mini", "z-ai/glm-5.3:free"],
  groq: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
  gemini: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
  nvidia: ["nvidia/nemotron-3.5-lightning-30b-a3b", "openai/gpt-oss-120b", "moonshotai/kimi-k3.1-pro"],
  zhipu: ["glm-5.4", "glm-4.7-flash", "glm-4.5"],
});

export const PROVIDERS = Object.freeze({
  openai: "openai-compatible",
  deepseek: "openai-compatible",
  qwen: "openai-compatible",
  openrouter: "openai-compatible",
  groq: "openai-compatible",
  nvidia: "openai-compatible",
  volcano: "openai-compatible",
  zhipu: "openai-compatible",
  huggingface: "openai-compatible",
  anthropic: "anthropic",
  gemini: "gemini",
});

function unique(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function createClientFor(provider, key, model) {
  if (COMPATIBLE.has(provider)) return new OpenAICompatibleProvider(provider, key, model);
  if (provider === "anthropic") return new AnthropicProvider(key, model);
  return new GeminiProvider(key, model);
}

function keysForProvider(env, provider, primaryProvider) {
  const pool = [];
  if (provider === primaryProvider) pool.push(...parseKeys(env.AI_API_KEY));
  for (const name of PROVIDER_KEY_ENV_NAMES[provider] || []) {
    pool.push(...parseKeys(env[name]));
  }
  return unique(pool);
}

function modelsForProvider(env, provider, primaryProvider, longDoc = false) {
  const pool = [];
  if (longDoc && LONGDOC_MODEL_CANDIDATES[provider]) {
    pool.push(...LONGDOC_MODEL_CANDIDATES[provider]);
  }
  if (provider === primaryProvider && typeof env.AI_MODEL === "string" && env.AI_MODEL.trim()) {
    pool.push(env.AI_MODEL.trim());
  }
  if (provider === "volcano") {
    pool.push(...parseKeys(env.VOLCANO_MODEL));
  }
  pool.push(...(MODEL_CANDIDATES[provider] || []));
  return unique(pool);
}

export function buildProviderGroups(env = {}, options = {}) {
  const primary = String(env.PROVIDER || DEFAULT_PROVIDER).trim().toLowerCase();
  if (!Object.hasOwn(PROVIDERS, primary)) {
    throw new Error("provider_unsupported:" + primary);
  }
  const preferredProvider =
    typeof options.preferredProvider === "string" && options.preferredProvider.trim()
      ? options.preferredProvider.trim().toLowerCase()
      : "";
  if (preferredProvider && !Object.hasOwn(PROVIDERS, preferredProvider)) {
    throw new Error("provider_unsupported:" + preferredProvider);
  }
  const preferredModel =
    typeof options.preferredModel === "string" && options.preferredModel.trim()
      ? options.preferredModel.trim()
      : "";

  const longDoc = options.longDoc === true;
  const customOrder = Array.isArray(options.providerOrder)
    ? options.providerOrder.map((p) => String(p || "").trim().toLowerCase()).filter((p) => Object.hasOwn(PROVIDERS, p))
    : [];
  const baseOrder = longDoc ? LONGDOC_FAILOVER_ORDER : FAILOVER_ORDER;
  const order = longDoc
    ? unique([...customOrder, ...baseOrder, preferredProvider, primary].filter(Boolean))
    : unique([preferredProvider, ...customOrder, primary, ...baseOrder].filter(Boolean));
  const groups = [];
  for (const name of order) {
    const keys = keysForProvider(env, name, primary);
    if (!keys.length) continue;
    let models = modelsForProvider(env, name, primary, longDoc);
    if (preferredModel && (name === preferredProvider || (!preferredProvider && models.includes(preferredModel)))) {
      models = unique([preferredModel, ...models]);
    }
    if (!models.length) continue;
    groups.push({
      provider: name,
      keys,
      models,
      createClient: (key, model) => createClientFor(name, key, model),
    });
  }
  return { primary, groups };
}

export function listConfiguredProviders(env = {}, options = {}) {
  try {
    const { primary, groups } = buildProviderGroups(env, options);
    return {
      defaultProvider: groups[0]?.provider || primary,
      defaultModel: groups[0]?.models?.[0] || "",
      providers: groups.map((g) => ({
        provider: g.provider,
        models: [...g.models],
        keyCount: g.keys.length,
      })),
    };
  } catch {
    return { defaultProvider: DEFAULT_PROVIDER, defaultModel: "", providers: [] };
  }
}

export function getProvider(env = {}, options = {}) {
  const { primary, groups } = buildProviderGroups(env, options);
  if (!groups.length) {
    throw new Error("provider_key_missing:" + primary + ":AI_API_KEY_required");
  }
  // Always route through ResilientProvider, even with a single key: its
  // completeDetailed drives completeStreamDetailed + onToken, while a bare
  // client short-circuited streaming (onToken never fired) and skipped
  // stickiness / negative-cache / first-token failover.
  return new ResilientProvider(groups, options);
}

export { DEFAULT_PROVIDER, FAILOVER_ORDER, MODEL_CANDIDATES, ResilientProvider };
