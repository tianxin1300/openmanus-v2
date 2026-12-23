import { ProviderHttpError, parseRetryAfterMs } from "./keys.mjs";

export class GeminiProvider {
  constructor(key, model = "gemini-2.5-flash") {
    this.provider = "gemini";
    this.key = key;
    this.model = model;
    this.lastUsed = { provider: "gemini", model: this.model };
  }

  async complete(messages) {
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
    let response;
    try {
      response = await fetch(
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
            generationConfig: {
              temperature: 0.15,
              responseMimeType: "application/json",
            },
          }),
        }
      );
    } catch {
      throw new Error("provider_network_error");
    }
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response, 0);
      throw new ProviderHttpError(response.status, retryAfterMs);
    }
    const result = await response.json();
    this.lastUsed = { provider: "gemini", model: this.model };
    return (
      result.candidates?.[0]?.content?.parts
        ?.map((part) => part.text || "")
        .join("") || ""
    );
  }
}
