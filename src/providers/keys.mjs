export const PROVIDER_KEY_ENV_NAMES = Object.freeze({
  groq: ["GROQ_KEYS", "GROQ_API_KEY"],
  openrouter: ["OPENROUTER_KEYS", "OPENROUTER_API_KEY"],
  gemini: ["GEMINI_KEYS", "GEMINI_API_KEY"],
  zhipu: ["ZHIPU_KEYS", "ZHIPU_API_KEY"],
  nvidia: ["NVIDIA_KEYS", "NVIDIA_API_KEY"],
  volcano: ["VOLCANO_API_KEY", "VOLCANO_KEYS"],
  deepseek: ["DEEPSEEK_KEYS", "DEEPSEEK_API_KEY"],
  qwen: ["QWEN_KEYS", "QWEN_API_KEY"],
  openai: ["OPENAI_KEYS", "OPENAI_API_KEY"],
  huggingface: ["HF_TOKEN", "HUGGINGFACE_KEYS"],
  anthropic: ["ANTHROPIC_KEYS", "ANTHROPIC_API_KEY"],
});

export function parseKeys(raw) {
  if (typeof raw !== "string") return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function collectAllProviderSecrets(env = {}) {
  const secrets = new Set([...parseKeys(env.AI_API_KEY), ...parseKeys(env.CLOUDFLARE_API_TOKEN), ...parseKeys(env.MCP_DISPATCH_TOKEN)]);
  for (const names of Object.values(PROVIDER_KEY_ENV_NAMES)) {
    for (const name of names) {
      for (const k of parseKeys(env[name])) secrets.add(k);
    }
  }
  return [...secrets].filter((s) => s.length >= 6);
}

export function redactAllSecrets(message, env = {}) {
  let out = String(message ?? "");
  for (const secret of collectAllProviderSecrets(env)) {
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

export function isRetryableStatus(status) {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}

export function parseRetryAfterMs(response, attempt = 0, maxWaitMs = 4000) {
  const cap = Math.max(0, Number(maxWaitMs) || 0);
  const header = response?.headers?.get?.("retry-after");
  if (typeof header === "string" && header.trim()) {
    const raw = header.trim();
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric >= 0) {
      return Math.min(cap, Math.round(numeric * 1000));
    }
    const parsedDate = Date.parse(raw);
    if (Number.isFinite(parsedDate)) {
      return Math.min(cap, Math.max(0, parsedDate - Date.now()));
    }
  }
  return Math.min(cap, 400 * Math.pow(2, Math.max(0, attempt)));
}

export class ProviderHttpError extends Error {
  constructor(status, retryAfterMs = null, code = null) {
    super(code || "provider_http_" + status);
    this.name = "ProviderHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function parseModelJson(text) {
  const raw = String(text ?? "").trim();
  if (!raw) throw new Error("provider_empty_json");
  try {
    return JSON.parse(raw);
  } catch {
    const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
      return JSON.parse(fence[1].trim());
    }
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(raw.slice(start, end + 1));
    }
    throw new Error("provider_invalid_json");
  }
}
