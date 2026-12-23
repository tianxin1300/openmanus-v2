import { ProviderHttpError, parseRetryAfterMs } from "./keys.mjs";

export class AnthropicProvider {
  constructor(key, model = "claude-3-5-haiku-latest") {
    this.provider = "anthropic";
    this.key = key;
    this.model = model;
    this.lastUsed = { provider: "anthropic", model: this.model };
  }

  async complete(messages) {
    const system = messages
      .filter((item) => item.role === "system")
      .map((item) => item.content)
      .join("\n");
    const conversation = messages
      .filter((item) => item.role !== "system")
      .map((item) => ({
        role: item.role === "assistant" ? "assistant" : "user",
        content: item.content,
      }));
    let response;
    try {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.key,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 4096,
          temperature: 0.15,
          system,
          messages: conversation,
        }),
      });
    } catch {
      throw new Error("provider_network_error");
    }
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response, 0);
      throw new ProviderHttpError(response.status, retryAfterMs);
    }
    const result = await response.json();
    this.lastUsed = { provider: "anthropic", model: this.model };
    return (
      result.content
        ?.filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("") || ""
    );
  }
}
