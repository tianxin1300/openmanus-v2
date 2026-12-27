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

export const DEFAULT_PROVIDER_TIMEOUT_MS = 45000;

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

export function normalizeFinishReason(raw) {
  const value = String(raw || "").trim().toLowerCase();
  if (!value) return "stop";
  if (value === "length" || value === "max_tokens" || value === "max_output_tokens") return "length";
  if (value === "stop" || value === "end_turn" || value === "stop_sequence") return "stop";
  if (value === "tool_calls" || value === "tool_use" || value === "function_call") return "tool_calls";
  if (value === "safety" || value === "recitation" || value === "content_filter") return "content_filter";
  return value;
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  }
  const inputTokens = Number(raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount ?? 0) || 0;
  const outputTokens = Number(raw.completion_tokens ?? raw.output_tokens ?? raw.candidatesTokenCount ?? 0) || 0;
  const totalTokens = Number(raw.total_tokens ?? raw.totalTokenCount ?? inputTokens + outputTokens) || (inputTokens + outputTokens);
  return { inputTokens, outputTokens, totalTokens };
}

export async function fetchWithTimeout(url, init = {}, timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS, externalSignal = null) {
  if (externalSignal?.aborted) throw new Error("provider_aborted");
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.min(180000, Number(timeoutMs)) : DEFAULT_PROVIDER_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("provider_timeout"));
  }, ms);
  const onExternalAbort = () => controller.abort(externalSignal.reason || new Error("provider_aborted"));
  if (externalSignal && typeof externalSignal.addEventListener === "function") {
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch {
    if (externalSignal?.aborted) throw new Error("provider_aborted");
    if (timedOut || controller.signal.aborted) throw new Error("provider_timeout");
    throw new Error("provider_network_error");
  } finally {
    clearTimeout(timer);
    if (externalSignal && typeof externalSignal.removeEventListener === "function") {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export class ProviderHttpError extends Error {
  constructor(status, retryAfterMs = null, code = null, upstream = null) {
    super(code || "provider_http_" + status);
    this.name = "ProviderHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    // Sanitized upstream error code/message (never the raw body, never a key).
    this.upstreamCode = upstream?.code || null;
    this.upstreamMessage = upstream?.message || null;
    this.upstreamMeta = upstream?.meta || null;
    this.rateLimit = upstream?.rateLimit || null;
  }
}

export function sanitizeUpstreamText(raw, secrets = []) {
  let out = String(raw ?? "");
  for (const secret of secrets) {
    if (secret && String(secret).length >= 4) out = out.split(String(secret)).join("[redacted]");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
  out = out.replace(/\b(?:sk|gsk|xai)-[A-Za-z0-9_-]{8,}\b/g, "[redacted]");
  return out.replace(/\s+/g, " ").trim().slice(0, 400);
}

export function readRateLimitHeaders(response) {
  const get = (name) => {
    try { const v = response?.headers?.get?.(name); return typeof v === "string" && v.trim() ? v.trim().slice(0, 64) : null; } catch { return null; }
  };
  const out = {
    retryAfter: get("retry-after"),
    remainingRequests: get("x-ratelimit-remaining-requests"),
    remainingTokens: get("x-ratelimit-remaining-tokens"),
    reset: get("x-ratelimit-reset"),
  };
  return Object.values(out).some(Boolean) ? out : null;
}

// Read an upstream error body once and reduce it to {code, message}, each
// sanitized and truncated. The raw body is never propagated.
export async function readUpstreamError(response, secrets = []) {
  try {
    const text = await response.text();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      const err = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
      const code = sanitizeUpstreamText(err?.code ?? err?.type ?? err?.status ?? "", secrets).slice(0, 64);
      const message = sanitizeUpstreamText(err?.message ?? "", secrets);
      // OpenRouter-style metadata distinguishes upstream congestion from
      // account quota; keep only fixed credential-free fields.
      const md = err?.metadata && typeof err.metadata === "object" ? err.metadata : null;
      const meta = md ? {
        providerCode: sanitizeUpstreamText(md.provider_code ?? "", secrets).slice(0, 64) || null,
        limitSource: sanitizeUpstreamText(md.limit_source ?? "", secrets).slice(0, 64) || null,
      } : null;
      const rateLimit = readRateLimitHeaders(response);
      if (code || message || meta || rateLimit) return { code: code || null, message: message || null, meta, rateLimit };
    } catch { /* fall through to plain text */ }
    const message = sanitizeUpstreamText(text, secrets);
    const rateLimit = readRateLimitHeaders(response);
    return message || rateLimit ? { code: null, message: message || null, rateLimit } : null;
  } catch {
    return null;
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
