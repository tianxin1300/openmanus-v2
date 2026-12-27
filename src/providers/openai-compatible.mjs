import { toOpenAIToolDefs, toOpenAIToolChoice, formatOpenAIMessages, normalizeOpenAIToolCalls, safeParseToolArgs } from "./tools-support.mjs";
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

// OpenRouter reasoning models: effort is always set explicitly so GLM
// never falls back to its upstream default "max". Reasoning output is
// excluded from the response and never rendered as body text.
const OPENROUTER_REASONING_MODELS = new Set(["z-ai/glm-5.3:free", "particle-ai/particle-1:free"]);
function applyReasoning(body, provider, model, options = {}) {
  if (provider === "groq" && /gpt-oss/i.test(model)) {
    body.reasoning_effort = "low";
    return;
  }
  if (provider === "openrouter" && OPENROUTER_REASONING_MODELS.has(model)) {
    const effort = ["low", "high"].includes(options.reasoningEffort) ? options.reasoningEffort : "low";
    body.reasoning = { effort, exclude: true };
  }
}

const ENDPOINTS = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  volcano: "https://ark.cn-beijing.volces.com/api/v3",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  huggingface: "https://router.huggingface.co/v1",
};

export class OpenAICompatibleProvider {
  constructor(provider, key, model, options = {}) {
    this.provider = provider;
    this.key = key;
    // Model candidates live in index.mjs only; no second default table.
    if (!model) throw new Error("provider_model_required:" + provider);
    this.model = model;
    this.endpoint = ENDPOINTS[provider];
    this.jsonMode = options.jsonMode !== false;
    this.defaultMaxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0 ? Math.trunc(Number(options.maxTokens)) : undefined;
    this.defaultTimeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_PROVIDER_TIMEOUT_MS;
    this.lastUsed = { provider: this.provider, model: this.model };
    this.lastResult = null;
  }

  async #send(messages, withResponseFormat, options = {}) {
    const temperature = Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.15;
    const maxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0
      ? Math.trunc(Number(options.maxTokens))
      : this.defaultMaxTokens;
    const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : this.defaultTimeoutMs;
    const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
    const body = { model: this.model, messages: hasTools ? formatOpenAIMessages(messages) : messages, temperature };
    if (maxTokens) body.max_tokens = maxTokens;
    if (hasTools) { body.tools = toOpenAIToolDefs(options.tools); body.tool_choice = toOpenAIToolChoice(options.toolChoice); }
    else if (withResponseFormat) body.response_format = { type: "json_object" };
    applyReasoning(body, this.provider, this.model, options);
    return fetchWithTimeout(this.endpoint + "/chat/completions", {
      method: "POST",
      headers: {
        authorization: "Bearer " + this.key,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }, timeoutMs, options.signal || null);
  }

  async completeStreamDetailed(messages, options = {}) {
    const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
    const body = {
      model: this.model,
      messages: hasTools ? formatOpenAIMessages(messages) : messages,
      temperature: Number.isFinite(Number(options.temperature)) ? Number(options.temperature) : 0.15,
      stream: true,
    };
    const maxTokens = Number.isFinite(Number(options.maxTokens)) && Number(options.maxTokens) > 0 ? Math.trunc(Number(options.maxTokens)) : this.defaultMaxTokens;
    if (maxTokens) body.max_tokens = maxTokens;
    if (hasTools) { body.tools = toOpenAIToolDefs(options.tools); body.tool_choice = toOpenAIToolChoice(options.toolChoice); }
    else if (options.jsonMode === true) body.response_format = { type: "json_object" };
    applyReasoning(body, this.provider, this.model, options);
    let text = "", finishReason = "stop", usage = null;
    const calls = new Map();
    await consumeEventStream(this.endpoint + "/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + this.key, "content-type": "application/json" },
      body: JSON.stringify(body),
    }, {
      timeoutMs: options.timeoutMs || this.defaultTimeoutMs,
      signal: options.signal,
      secrets: [this.key],
      onEvent: async (chunk) => {
        if (chunk.usage) usage = chunk.usage;
        for (const choice of chunk.choices || []) {
          const delta = choice.delta || choice.message || {};
          if (delta.content || delta.tool_calls?.length || delta.reasoning || delta.reasoning_content) {
            await options.onActivity?.();
          }
          if (typeof delta.content === "string" && delta.content) {
            text += delta.content;
            await options.onToken?.(delta.content);
          }
          for (const item of delta.tool_calls || []) {
            const index = Number(item.index) || 0;
            const call = calls.get(index) || { id: "", name: "", arguments: "" };
            if (item.id) call.id = item.id;
            if (item.function?.name) call.name += item.function.name;
            if (item.function?.arguments) call.arguments += item.function.arguments;
            calls.set(index, call);
          }
          if (choice.finish_reason) finishReason = choice.finish_reason;
        }
      },
    });
    const tool_calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([index, call]) => ({
      id: call.id || "call_" + index, name: call.name.trim(), arguments: safeParseToolArgs(call.arguments),
    })).filter(call => call.name);
    const detail = {
      text, ...(tool_calls.length ? { tool_calls } : {}),
      finish_reason: normalizeFinishReason(finishReason), usage: normalizeUsage(usage),
      provider: this.provider, model: this.model,
    };
    this.lastUsed = { provider: this.provider, model: this.model };
    this.lastResult = detail;
    return detail;
  }

  async completeDetailed(messages, options = {}) {
    const useJsonMode = options.jsonMode !== undefined ? Boolean(options.jsonMode) : this.jsonMode;
    let response = await this.#send(messages, useJsonMode, options);
    if (response.status === 400 && useJsonMode) {
      response = await this.#send(messages, false, options);
    }
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response, 0);
      throw new ProviderHttpError(response.status, retryAfterMs, null, await readUpstreamError(response, [this.key]));
    }
    const result = await response.json();
    const choice = result?.choices?.[0] || {};
    const tool_calls = normalizeOpenAIToolCalls(choice);
    const detail = {
      text: choice?.message?.content || "",
      ...(tool_calls.length ? { tool_calls } : {}),
      finish_reason: normalizeFinishReason(choice?.finish_reason),
      usage: normalizeUsage(result?.usage),
      provider: this.provider,
      model: this.model,
    };
    this.lastUsed = { provider: this.provider, model: this.model };
    this.lastResult = detail;
    return detail;
  }

  async complete(messages, options = {}) {
    const detail = await this.completeDetailed(messages, options);
    return options?.detailed ? detail : detail.text;
  }
}

