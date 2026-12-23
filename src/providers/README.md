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
`AI_MODEL=openai/gpt-oss-120b`, with the existing legacy Worker binding identified as its source. The current manual
workflow expects a V2-scoped GitHub Actions secret `GROQ_KEYS`; the legacy source is a
Cloudflare Worker Var, not a GitHub Secret, so automatic cross-scope transfer remains an
explicit deployment blocker rather than being falsely reported as complete.

The live gateway also contains `GITHUB_MODELS_TOKEN`, `HF_TOKEN`, and `TOTER_API_KEY`
bindings. GitHub Models was explicitly removed from the active source after endpoint
failures; the current Worker source does not route HF or Toter through its active model
rotation. They are therefore inventory entries, not verified active providers. Coze and
Dify are bot/app integrations, not general model-protocol adapters.

Missing credentials fail closed with `provider_key_missing:<provider>:AI_API_KEY_required`.
Unknown providers fail closed with `provider_unsupported:<provider>`.