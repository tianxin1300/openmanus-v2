import { toAnthropicToolDefs, normalizeAnthropicToolCalls } from "./tools-support.mjs";
import {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  ProviderHttpError,
  fetchWithTimeout,
  normalizeFinishReason,
  normalizeUsage,
  parseRetryAfterMs,
} from "./keys.mjs";

export class AnthropicProvider {
  constructor(key, model = "claude-3-5-haiku-latest", options = {}) {
    this.provider = "anthropic";
    this.key = key;
    this.model = model;
    this.defaultMaxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0 ? Math.trunc(Number(options.maxTokens)) : 4096;
    this.defaultTimeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_PROVIDER_TIMEOUT_MS;
    this.lastUsed = { provider: "anthropic", model: this.model };
    this.lastResult = null;
  }

  async completeDetailed(messages, options = {}) {
    const system = messages
      .filter((item) => item.role === "system")
      .map((item) => item.content)
      .join("\n");
    const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
    const conversation = messages
      .filter((item) => item.role !== "system")
      .map((item) => {
        if (item.role === "tool") return { role: "user", content: [{ type: "tool_result", tool_use_id: String(item.tool_call_id || "call_0"), content: typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? null) }] };
        if (item.role === "assistant" && Array.isArray(item.tool_calls) && item.tool_calls.length) {
          return { role: "assistant", content: [...(item.content ? [{ type: "text", text: item.content }] : []), ...item.tool_calls.map((c) => ({ type: "tool_use", id: String(c.id || "call_0"), name: c.name, input: c.arguments || {} }))] };
        }
        return { role: item.role === "assistant" ? "assistant" : "user", content: String(item.content ?? "") };
      });
    const temperature = Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.15;
    const maxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0
      ? Math.trunc(Number(options.maxTokens))
      : this.defaultMaxTokens;
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : this.defaultTimeoutMs;
    const response = await fetchWithTimeout("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: maxTokens,
        temperature,
        system,
        ...(hasTools ? { tools: toAnthropicToolDefs(options.tools) } : {}),
        messages: conversation,
      }),
    }, timeoutMs, options.signal || null);
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response, 0);
      throw new ProviderHttpError(response.status, retryAfterMs);
    }
    const result = await response.json();
    const text =
      result.content
        ?.filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("") || "";
    const tool_calls = normalizeAnthropicToolCalls(result);
    const detail = {
      text,
      ...(tool_calls.length ? { tool_calls } : {}),
      finish_reason: normalizeFinishReason(result?.stop_reason),
      usage: normalizeUsage(result?.usage),
      provider: "anthropic",
      model: this.model,
    };
    this.lastUsed = { provider: "anthropic", model: this.model };
    this.lastResult = detail;
    return detail;
  }

  async complete(messages, options = {}) {
    const detail = await this.completeDetailed(messages, options);
    return options?.detailed ? detail : detail.text;
  }
}
