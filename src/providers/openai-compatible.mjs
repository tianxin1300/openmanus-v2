const ENDPOINTS = {
  openai: "https://api.openai.com/v1",
  deepseek: "https://api.deepseek.com/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  volcano: "https://ark.cn-beijing.volces.com/api/v3",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  "github-models": "https://models.inference.ai.azure.com",
  huggingface: "https://router.huggingface.co/v1",
};
const DEFAULT_MODELS = {
  openai: "gpt-4.1-mini",
  deepseek: "deepseek-chat",
  qwen: "qwen-plus",
  openrouter: "openai/gpt-4o-mini",
  groq: "llama-3.3-70b-versatile",
  nvidia: "meta/llama-3.3-70b-instruct",
  volcano: "doubao-seed-1-6-251015",
  zhipu: "glm-4.5",
  "github-models": "gpt-4o-mini",
  huggingface: "openai/gpt-oss-120b",
};
export class OpenAICompatibleProvider {
  constructor(provider, key, model) {
    this.provider = provider;
    this.key = key;
    this.model = model || DEFAULT_MODELS[provider];
    this.endpoint = ENDPOINTS[provider];
  }
  async complete(messages) {
    let response;
    try {
      response = await fetch(this.endpoint + "/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + this.key, "content-type": "application/json" },
        body: JSON.stringify({ model: this.model, messages, temperature: 0.15, response_format: { type: "json_object" } }),
      });
    } catch {
      throw new Error("provider_network_error");
    }
    if (!response.ok) throw new Error("provider_http_" + response.status);
    const result = await response.json();
    return result.choices?.[0]?.message?.content || "";
  }
}
export { DEFAULT_MODELS as COMPATIBLE_DEFAULT_MODELS };
