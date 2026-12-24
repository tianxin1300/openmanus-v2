import {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  ProviderHttpError,
  fetchWithTimeout,
  normalizeFinishReason,
  normalizeUsage,
  parseRetryAfterMs,
} from "./keys.mjs";

export class GeminiProvider {
  constructor(key, model = "gemini-2.5-flash", options = {}) {
    this.provider = "gemini";
    this.key = key;
    this.model = model;
    this.jsonMode = options.jsonMode !== false;
    this.defaultMaxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0 ? Math.trunc(Number(options.maxTokens)) : undefined;
    this.defaultTimeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_PROVIDER_TIMEOUT_MS;
    this.lastUsed = { provider: "gemini", model: this.model };
    this.lastResult = null;
  }

  async completeDetailed(messages, options = {}) {
    const system = messages
      .filter((item) => item.role === "system")
      .map((item) => item.content)
      .join("\n");
    const contents = messages
      .filter((item) => item.role !== "system")
      .map((item) => ({
        role: item.role === "assistant" ? "model" : "user",
        parts: [{ text: item.content }],
      }));
    const useJsonMode = options.jsonMode !== undefined ? Boolean(options.jsonMode) : this.jsonMode;
    const temperature = Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.15;
    const maxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0
      ? Math.trunc(Number(options.maxTokens))
      : this.defaultMaxTokens;
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : this.defaultTimeoutMs;
    const generationConfig = { temperature };
    if (useJsonMode) generationConfig.responseMimeType = "application/json";
    if (maxTokens) generationConfig.maxOutputTokens = maxTokens;

    const response = await fetchWithTimeout(
      "https://generativelanguage.googleapis.com/v1beta/models/" +
        encodeURIComponent(this.model) +
        ":generateContent",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.key,
        },
        body: JSON.stringify({
          systemInstruction: system ? { parts: [{ text: system }] } : undefined,
          contents,
          generationConfig,
        }),
      },
      timeoutMs,
      options.signal || null
    );
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response, 0);
      throw new ProviderHttpError(response.status, retryAfterMs);
    }
    const result = await response.json();
    const candidate = result?.candidates?.[0] || {};
    const text =
      candidate?.content?.parts
        ?.map((part) => part.text || "")
        .join("") || "";
    const detail = {
      text,
      finish_reason: normalizeFinishReason(candidate?.finishReason),
      usage: normalizeUsage(result?.usageMetadata),
      provider: "gemini",
      model: this.model,
    };
    this.lastUsed = { provider: "gemini", model: this.model };
    this.lastResult = detail;
    return detail;
  }

  async complete(messages, options = {}) {
    const detail = await this.completeDetailed(messages, options);
    return options?.detailed ? detail : detail.text;
  }
}
