# Provider adapters

All providers implement one `complete(messages)` contract. The server selects a protocol adapter with
`PROVIDER`, receives the credential only through the Cloudflare Worker Secret `AI_API_KEY`, and
selects the model with `AI_MODEL`. Credentials are never included in task records, audit payloads,
logs, or HTTP responses.

- OpenAI-compatible adapter: OpenAI, DeepSeek, Qwen/DashScope, OpenRouter, Groq,
  NVIDIA NIM, Volcano Engine/Doubao, Zhipu/GLM, Hugging Face Router.
- Native Anthropic Messages adapter: Anthropic.
- Native Gemini generateContent adapter: Google Gemini.

## Legacy credential mapping

The deployment workflow reads the selected provider's existing binding from the legacy
`openmanus-gateway` Worker and writes it directly as the V2 Worker Secret `AI_API_KEY`.
The workflow masks the value before any subsequent log output and reports only the source binding,
provider, transfer status, and byte length.

| V2 provider | Legacy Worker binding |
| --- | --- |
| `openai` | `OPENAI_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `qwen` | `QWEN_API_KEY` |
| `openrouter` | `OPENROUTER_KEYS` |
| `groq` | `GROQ_KEYS` |
| `nvidia` | `NVIDIA_KEYS` |
| `volcano` | `VOLCANO_API_KEY` |
| `zhipu` | `ZHIPU_KEYS` |
| `huggingface` | `HF_TOKEN` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `gemini` | `GEMINI_KEYS` |

A provider whose legacy binding is absent or is not exposed as readable `plain_text` fails closed;
there is no silent fallback to another vendor's key. On pushes to `main`, the deployment workflow
first runs a read-only preflight: it checks that `CLOUDFLARE_API_TOKEN` exists and is active,
verifies account-scoped Workers Scripts Read/Write plus Access Service Token/Policy permissions,
and reads the selected legacy binding without printing it. A failed preflight blocks deployment.

After deployment and credential transfer, the workflow verifies that an unauthenticated
`/api/session` request is blocked by Cloudflare Access. It then creates a 15-minute, narrowly
scoped Access Service Token and a temporary policy for that exact token, calls `/api/session`
with the Access service-token headers, verifies the authenticated principal response, and deletes
both temporary Access resources in a cleanup path. The client ID and secret are masked and never
logged or persisted as GitHub secrets. Any failed check stops the workflow.

## Production default

The legacy production gateway's live source order and work model chain identify Groq first.
V2 therefore defaults to `PROVIDER=groq` and `AI_MODEL=openai/gpt-oss-120b`. The legacy Worker
currently exposes `GROQ_KEYS` as a plain-text binding; the deployment workflow transfers it to
the V2 `AI_API_KEY` Secret after the V2 Worker is created.

The live gateway also contains `GITHUB_MODELS_TOKEN`, `HF_TOKEN`, and `TOTER_API_KEY`
bindings. GitHub Models was explicitly removed from the active source after endpoint failures;
Toter is not an implemented provider adapter. Coze and Dify are bot/app integrations, not general
model-protocol adapters.

Missing credentials fail closed with `provider_key_missing:<provider>:AI_API_KEY_required`.
Unknown providers fail closed with `provider_unsupported:<provider>`.