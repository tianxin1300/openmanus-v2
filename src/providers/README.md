# Provider adapters

All providers implement one `complete(messages)` contract. The server selects a protocol adapter with
`PROVIDER`, receives the credential only through `AI_API_KEY`, and selects the model with `AI_MODEL`.
Credentials are never included in task records, audit payloads, logs, or HTTP responses.

- OpenAI-compatible adapter: OpenAI, DeepSeek, Qwen/DashScope, OpenRouter, Groq,
  NVIDIA NIM, Volcano Engine/Doubao, Zhipu/GLM, Hugging Face Router.
- Native Anthropic Messages adapter: Anthropic.
- Native Gemini generateContent adapter: Google Gemini.

## Production default

The legacy production gateway's live source order is Groq, OpenRouter, Cerebras, DeepSeek,
Zhipu, NVIDIA, Gemini, Coze, Volcano, CFAI, Claude. Its work model chain also identifies
Groq `openai/gpt-oss-120b` first, followed by OpenRouter and Gemini. The live Worker has a
configured `GROQ_KEYS` binding. V2 therefore defaults to `PROVIDER=groq` and
`AI_MODEL=openai/gpt-oss-120b`, using the existing legacy Worker binding as the source
for the generic `AI_API_KEY` at deployment time.

The live gateway also contains GitHub Models token configuration, but its current source
explicitly removed that provider after the supported endpoints failed. It is intentionally
not advertised as a working provider. Coze and Dify are bot/app integrations, not general
model-protocol adapters.

Missing credentials fail closed with `provider_key_missing:<provider>:AI_API_KEY_required`.
Unknown providers fail closed with `provider_unsupported:<provider>`.
