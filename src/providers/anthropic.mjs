import { toAnthropicToolDefs, toAnthropicToolChoice, normalizeAnthropicToolCalls, safeParseToolArgs } from "./tools-support.mjs";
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

  async completeStreamDetailed(messages, options = {}) {
    const system = messages.filter(item => item.role === "system").map(item => item.content).join("\n");
    const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
    const conversation = messages.filter(item => item.role !== "system").map(item => {
      if (item.role === "tool") return { role: "user", content: [{ type: "tool_result", tool_use_id: String(item.tool_call_id || "call_0"), content: typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? null) }] };
      if (item.role === "assistant" && Array.isArray(item.tool_calls) && item.tool_calls.length) return { role: "assistant", content: [...(item.content ? [{ type: "text", text: item.content }] : []), ...item.tool_calls.map(c => ({ type: "tool_use", id: String(c.id || "call_0"), name: c.name, input: c.arguments || {} }))] };
      return { role: item.role === "assistant" ? "assistant" : "user", content: String(item.content ?? "") };
    });
    const blocks = new Map();
    let finishReason = "stop", usage = null;
    await consumeEventStream("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": this.key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: this.model, max_tokens: options.maxTokens || this.defaultMaxTokens,
        temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.15,
        system, stream: true, ...(hasTools ? { tools: toAnthropicToolDefs(options.tools), tool_choice: toAnthropicToolChoice(options.toolChoice) } : {}),
        messages: conversation,
      }),
    }, {
      timeoutMs: options.timeoutMs || this.defaultTimeoutMs,
      signal: options.signal,
      secrets: [this.key],
      onEvent: async (event, frame) => {
        const type = frame.split("\n").find(line => line.startsWith("event:"))?.slice(6).trim() || "";
        if (type === "complete") { for (const [index, block] of (event.content || []).entries()) blocks.set(index, block); finishReason = event.stop_reason || finishReason; usage = event.usage || usage; }
        if (type === "message_start") usage = event.message?.usage || usage;
        if (type === "content_block_start") blocks.set(event.index, { ...(event.content_block || {}) });
        if (type === "content_block_delta") { await options.onActivity?.();
          const block = blocks.get(event.index) || {};
          const delta = event.delta || {};
          if (delta.type === "text_delta" && delta.text) {
            block.text = (block.text || "") + delta.text;
            await options.onToken?.(delta.text);
          }
          if (delta.type === "input_json_delta") block.partial_json = (block.partial_json || "") + (delta.partial_json || "");
          blocks.set(event.index, block);
        }
        if (type === "message_delta") { finishReason = event.delta?.stop_reason || finishReason; usage = { ...(usage || {}), ...(event.usage || {}) }; }
      },
    });
    const content = [...blocks.entries()].sort((a,b) => a[0]-b[0]).map(([, block]) => {
      if (block.type === "tool_use" && block.partial_json) return { ...block, input: safeParseToolArgs(block.partial_json) };
      return block;
    });
    const result = { content, stop_reason: finishReason, usage };
    const text = content.filter(part => part.type === "text").map(part => part.text || "").join("");
    const tool_calls = normalizeAnthropicToolCalls(result);
    const detail = { text, ...(tool_calls.length ? { tool_calls } : {}), finish_reason: normalizeFinishReason(finishReason), usage: normalizeUsage(usage), provider: "anthropic", model: this.model };
    this.lastUsed = { provider: "anthropic", model: this.model };
    this.lastResult = detail;
    return detail;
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
        ...(hasTools ? { tools: toAnthropicToolDefs(options.tools), tool_choice: toAnthropicToolChoice(options.toolChoice) } : {}),
        messages: conversation,
      }),
    }, timeoutMs, options.signal || null);
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response, 0);
      throw new ProviderHttpError(response.status, retryAfterMs, null, await readUpstreamError(response, [this.key]));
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