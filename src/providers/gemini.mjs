import { toGeminiToolDefs, toGeminiToolConfig, normalizeGeminiToolCalls } from "./tools-support.mjs";
import { consumeEventStream } from "./stream.mjs";
import {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  ProviderHttpError,
  fetchWithTimeout,
  normalizeFinishReason,
  normalizeUsage,
  parseRetryAfterMs,
  readUpstreamError,
} from "./keys.mjs";

export class GeminiProvider {
  constructor(key, model = "gemini-3.8-flash", options = {}) {
    this.provider = "gemini";
    this.key = key;
    this.model = model;
    this.jsonMode = options.jsonMode !== false;
    this.defaultMaxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0 ? Math.trunc(Number(options.maxTokens)) : undefined;
    this.defaultTimeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_PROVIDER_TIMEOUT_MS;
    this.lastUsed = { provider: "gemini", model: this.model };
    this.lastResult = null;
  }

  async completeStreamDetailed(messages, options = {}) {
    const system = messages.filter(item => item.role === "system").map(item => item.content).join("\n");
    const contents = messages.filter(item => item.role !== "system").map(item => {
      if (item.role === "tool") return { role: "user", parts: [{ functionResponse: { name: item.name || "tool", response: { result: item.content } } }] };
      if (item.role === "assistant" && Array.isArray(item.tool_calls) && item.tool_calls.length) return { role: "model", parts: item.tool_calls.map(c => ({ functionCall: { name: c.name, args: c.arguments || {} }, ...(c.thought_signature || c.thoughtSignature ? { thoughtSignature: c.thought_signature || c.thoughtSignature } : {}) })) };
      return { role: item.role === "assistant" ? "model" : "user", parts: [{ text: String(item.content ?? "") }] };
    });
    const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
    const generationConfig = { temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.15 };
    if (!hasTools && options.jsonMode === true) generationConfig.responseMimeType = "application/json";
    const maxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0 ? Math.trunc(Number(options.maxTokens)) : this.defaultMaxTokens;
    if (maxTokens) generationConfig.maxOutputTokens = maxTokens;
    const parts = [];
    let finishReason = "STOP", usage = null, text = "";
    await consumeEventStream(
      "https://generativelanguage.googleapis.com/v1beta/models/" + encodeURIComponent(this.model) + ":streamGenerateContent?alt=sse",
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.key },
        body: JSON.stringify({ systemInstruction: system ? { parts: [{ text: system }] } : undefined, contents, ...(hasTools ? { tools: toGeminiToolDefs(options.tools), toolConfig: toGeminiToolConfig(options.toolChoice) } : {}), generationConfig }),
      },
      {
        timeoutMs: options.timeoutMs || this.defaultTimeoutMs,
        signal: options.signal,
        secrets: [this.key],
        onEvent: async (event) => {
          const candidate = event.candidates?.[0] || {};
          for (const part of candidate.content?.parts || []) { await options.onActivity?.();
            if (typeof part.text === "string" && part.text) { text += part.text; await options.onToken?.(part.text); }
            if (part.functionCall) parts.push(part);
          }
          finishReason = candidate.finishReason || finishReason;
          usage = event.usageMetadata || usage;
        },
      }
    );
    const candidate = { content: { parts } };
    const tool_calls = normalizeGeminiToolCalls(candidate);
    const detail = { text, ...(tool_calls.length ? { tool_calls } : {}), finish_reason: normalizeFinishReason(finishReason), usage: normalizeUsage(usage), provider: "gemini", model: this.model };
    this.lastUsed = { provider: "gemini", model: this.model };
    this.lastResult = detail;
    return detail;
  }

  async completeDetailed(messages, options = {}) {
    const system = messages
      .filter((item) => item.role === "system")
      .map((item) => item.content)
      .join("\n");
    const contents = messages
      .filter((item) => item.role !== "system")
      .map((item) => {
        if (item.role === "tool") return { role: "user", parts: [{ functionResponse: { name: item.name || "tool", response: { result: item.content } } }] };
        if (item.role === "assistant" && Array.isArray(item.tool_calls) && item.tool_calls.length) {
          return { role: "model", parts: item.tool_calls.map((c) => ({ functionCall: { name: c.name, args: c.arguments || {} }, ...(c.thought_signature || c.thoughtSignature ? { thoughtSignature: c.thought_signature || c.thoughtSignature } : {}) })) };
        }
        return { role: item.role === "assistant" ? "model" : "user", parts: [{ text: String(item.content ?? "") }] };
      });
    const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
    const useJsonMode = !hasTools && (options.jsonMode !== undefined ? Boolean(options.jsonMode) : this.jsonMode);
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
          ...(hasTools ? { tools: toGeminiToolDefs(options.tools), toolConfig: toGeminiToolConfig(options.toolChoice) } : {}),
          generationConfig,
        }),
      },
      timeoutMs,
      options.signal || null
    );
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response, 0);
      throw new ProviderHttpError(response.status, retryAfterMs, null, await readUpstreamError(response, [this.key]));
    }
    const result = await response.json();
    const candidate = result?.candidates?.[0] || {};
    const text =
      candidate?.content?.parts
        ?.map((part) => part.text || "")
        .join("") || "";
    const tool_calls = normalizeGeminiToolCalls(candidate);
    const detail = {
      text,
      ...(tool_calls.length ? { tool_calls } : {}),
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