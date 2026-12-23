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

const MODEL_CANDIDATES = Object.freeze({
  groq: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
  openrouter: [
    "z-ai/glm-5.3:free",
    "meta/muse-ember-1.1:free",
    "google/gemma-4-31b:free",
    "openai/gpt-4o-mini",
  ],
  gemini: ["gemini-2.5-flash", "gemini-2.0-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite"],
  zhipu: ["glm-4.7-flash", "glm-5.4", "glm-4.5"],
  nvidia: ["meta/llama-3.3-70b-instruct", "nvidia/nemotron-3-ultra-550b-a55b", "moonshotai/kimi-k3.1-pro"],
  volcano: ["doubao-seed-1.6-flash", "doubao-seed-1-6-251015"],
  deepseek: ["deepseek-chat"],
  qwen: ["qwen-plus"],
  openai: ["gpt-4.1-mini"],
  huggingface: ["openai/gpt-oss-120b"],
  anthropic: ["claude-3-5-haiku-latest"],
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

function modelsForProvider(env, provider, primaryProvider) {
  const pool = [];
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

  const customOrder = Array.isArray(options.providerOrder)
    ? options.providerOrder.map((p) => String(p || "").trim().toLowerCase()).filter((p) => Object.hasOwn(PROVIDERS, p))
    : [];
  const order = unique([preferredProvider, ...customOrder, primary, ...FAILOVER_ORDER].filter(Boolean));
  const groups = [];
  for (const name of order) {
    const keys = keysForProvider(env, name, primary);
    if (!keys.length) continue;
    let models = modelsForProvider(env, name, primary);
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
  const hasPoolEnv = FAILOVER_ORDER.some((name) =>
    (PROVIDER_KEY_ENV_NAMES[name] || []).some((envName) => parseKeys(env[envName]).length > 0)
  );
  const singlePrimaryKey =
    groups.length === 1 && groups[0].provider === primary && groups[0].keys.length === 1;
  if (singlePrimaryKey && !hasPoolEnv && !options.forceRouter && !options.preferredProvider && options.rotateKeysOn429 !== false && !Array.isArray(options.providerOrder)) {
    const model =
      typeof options.preferredModel === "string" && options.preferredModel.trim()
        ? options.preferredModel.trim()
        : typeof env.AI_MODEL === "string" && env.AI_MODEL.trim()
          ? env.AI_MODEL.trim()
          : undefined;
    return createClientFor(primary, groups[0].keys[0], model);
  }
  return new ResilientProvider(groups, options);
}

export { DEFAULT_PROVIDER, FAILOVER_ORDER, MODEL_CANDIDATES, ResilientProvider };
