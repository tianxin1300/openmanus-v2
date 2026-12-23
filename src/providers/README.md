# Provider adapters

The single provider contract is `complete(messages)`. The server selects one adapter with
`PROVIDER`, passes the credential only as `AI_API_KEY`, and selects the model with
`AI_MODEL`. No provider key is returned to the browser, task record, audit payload, or logs.

- OpenAI-compatible adapter: OpenAI, DeepSeek, Qwen/DashScope, OpenRouter, Groq,
  NVIDIA NIM, Volcano Engine/Doubao, Zhipu/GLM, GitHub Models, Hugging Face Router.
- Native Anthropic Messages adapter: Anthropic.
- Native Gemini generateContent adapter: Google Gemini.

The default is Gemini because the read-only Cloudflare Worker metadata inventory found
an existing `GEMINI_API_KEY` binding. The deployment workflow must map that existing
credential into `AI_API_KEY`; it must not create or request a replacement key.
Missing credentials fail closed with `provider_key_missing:<provider>:AI_API_KEY_required`.
Unknown providers fail closed with `provider_unsupported:<provider>`.

Coze and Dify credentials found in the legacy Worker inventory identify bot/app integrations,
not a confirmed general-purpose model API. They are not falsely advertised as model providers.
