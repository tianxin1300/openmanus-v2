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

// Probe-decided task ranking (docs/model-probe-results.md, probed
// 2026-12-27T18:57Z on 788480e): only five-check passers rank at the
// front. GLM 5.3 and Particle-1 both 429'd in the probe, so they stay
// in the pool (ordinary order, task tail) but do not lead task turns
// until a re-probe passes them.
export const TASK_PRIORITY_MODELS = Object.freeze([
  Object.freeze({ provider: "groq", model: "openai/gpt-oss-120b" }),
  Object.freeze({ provider: "groq", model: "openai/gpt-oss-20b" }),
  Object.freeze({ provider: "openrouter", model: "openai/gpt-4o-mini" }),
  Object.freeze({ provider: "zhipu", model: "glm-4.5" }),
  Object.freeze({ provider: "gemini", model: "gemini-3.5-flash-lite" }),
  Object.freeze({ provider: "zhipu", model: "glm-5.4" }),
  Object.freeze({ provider: "nvidia", model: "nvidia/nemotron-3.5-lightning-30b-a3b" }),
]);

export const TASK_FAILOVER_ORDER = FAILOVER_ORDER;

// Coding / terminal / task turns route to the task model ranking;
// ordinary chat keeps the existing order. Conservative keyword gate:
// greetings and general questions never match.
const TASK_MESSAGE_RE = /(workspace_exec|git\s+(status|branch|commit|push|pull|diff|log|checkout|merge|rebase)|mkdir|npm\s+(test|run|install)|pnpm|yarn|node\s+\S+\.mjs|python3?\s|执行|运行|跑一下|跑一遍|命令|终端|代码|编程|写文件|创建文件|新建文件|修改文件|文件|新增|添加一行|删除文件|更新文件|改代码|修(复|bug|好)|bug|报错|测试|部署|提交|分支|仓库|repo|pull request|\bPR\b|commit|push|合并|审批卡|任务分支|exec loop|probe|建文件|建个文件|建目录|应用补丁|补丁|看看[^。！？?]*项目|项目[^。！？?]*问题|检查[^。！？?]*项目)/i;
export function isTaskLikeMessage(message) {
  return TASK_MESSAGE_RE.test(String(message || ""));
}

const MODEL_CANDIDATES = Object.freeze({
  groq: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
  // Ordinary chat keeps the paid/stable model first; task mode reorders
  // this same pool by probe results in modelsForProvider below.
  // No model is removed in either mode.
  openrouter: ["openai/gpt-4o-mini", "z-ai/glm-5.3:free", "particle-ai/particle-1:free"],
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
  openrouter: ["openai/gpt-4o-mini", "z-ai/glm-5.3:free", "particle-ai/particle-1:free"],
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

function modelsForProvider(env, provider, primaryProvider, longDoc = false, taskMode = false) {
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
  const models = unique(pool);
  if (taskMode) {
    const priority = TASK_PRIORITY_MODELS.filter((entry) => entry.provider === provider)
      .map((entry) => entry.model).filter((model) => models.includes(model));
    if (priority.length) return unique([...priority, ...models]);
  }
  return models;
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
  const taskMode = options.taskMode === true && !longDoc;
  const customOrder = Array.isArray(options.providerOrder)
    ? options.providerOrder.map((p) => String(p || "").trim().toLowerCase()).filter((p) => Object.hasOwn(PROVIDERS, p))
    : [];
  const baseOrder = longDoc ? LONGDOC_FAILOVER_ORDER : taskMode ? TASK_FAILOVER_ORDER : FAILOVER_ORDER;
  // Task ranking is a product rule, not a user-order preference: the
  // stored default providerOrder must not demote the probe ranking.
  // An explicit preferredProvider still wins.
  const order = longDoc
    ? unique([...customOrder, ...baseOrder, preferredProvider, primary].filter(Boolean))
    : taskMode
      ? unique([preferredProvider, ...baseOrder, primary].filter(Boolean))
      : unique([preferredProvider, ...customOrder, primary, ...baseOrder].filter(Boolean));
  const groups = [];
  for (const name of order) {
    const keys = keysForProvider(env, name, primary);
    if (!keys.length) continue;
    let models = modelsForProvider(env, name, primary, longDoc, taskMode);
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
  const preferredProvider = typeof options.preferredProvider === "string" ? options.preferredProvider.trim() : "";
  if (!groups.length) {
    throw new Error("provider_key_missing:" + primary + ":AI_API_KEY_required");
  }
  // Always route through ResilientProvider, even with a single key: its
  // completeDetailed drives completeStreamDetailed + onToken, while a bare
  // client short-circuited streaming (onToken never fired) and skipped
  // stickiness / negative-cache / first-token failover.
  return new ResilientProvider(groups, {
    ...options,
    taskMode: options.taskMode === true,
    reasoningEffort: options.reasoningEffort || (options.taskMode === true || options.longDoc === true ? "high" : "low"),
    priorityCandidates: options.taskMode === true && !preferredProvider ? TASK_PRIORITY_MODELS : [],
  });
}

export { DEFAULT_PROVIDER, FAILOVER_ORDER, MODEL_CANDIDATES, ResilientProvider };
