import { ProviderHttpError, parseRetryAfterMs } from "./keys.mjs";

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

const DEFAULT_MODELS = {
  openai: "gpt-4.1-mini",
  deepseek: "deepseek-chat",
  qwen: "qwen-plus",
  openrouter: "openai/gpt-4o-mini",
  groq: "openai/gpt-oss-120b",
  nvidia: "meta/llama-3.3-70b-instruct",
  volcano: "doubao-seed-1-6-251015",
  zhipu: "glm-4.5",
  huggingface: "openai/gpt-oss-120b",
};

export class OpenAICompatibleProvider {
  constructor(provider, key, model, options = {}) {
    this.provider = provider;
    this.key = key;
    this.model = model || DEFAULT_MODELS[provider];
    this.endpoint = ENDPOINTS[provider];
    this.jsonMode = options.jsonMode !== false;
    this.lastUsed = { provider: this.provider, model: this.model };
  }

  async #send(messages, withResponseFormat) {
    const body = { model: this.model, messages, temperature: 0.15 };
    if (withResponseFormat) body.response_format = { type: "json_object" };
    if (this.provider === "groq" && /gpt-oss/i.test(this.model)) {
      body.reasoning_effort = "low";
    }
    let response;
    try {
      response = await fetch(this.endpoint + "/chat/completions", {
        method: "POST",
        headers: {
          authorization: "Bearer " + this.key,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error("provider_network_error");
    }
    return response;
  }

  async complete(messages) {
    let response = await this.#send(messages, this.jsonMode);
    if (response.status === 400 && this.jsonMode) {
      response = await this.#send(messages, false);
    }
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response, 0);
      throw new ProviderHttpError(response.status, retryAfterMs);
    }
    const result = await response.json();
    this.lastUsed = { provider: this.provider, model: this.model };
    return result.choices?.[0]?.message?.content || "";
  }
}

export { DEFAULT_MODELS as COMPATIBLE_DEFAULT_MODELS };
