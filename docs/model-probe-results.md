# Model probe results

- Probed at: 2026-12-27T18:57:02.470Z
- Base SHA: 788480e8f1237c1e47ba5378b0fa86b9286d574f
- Healthy: 7/20
- Task-eligible: groq/openai/gpt-oss-120b, groq/openai/gpt-oss-20b, openrouter/openai/gpt-4o-mini, gemini/gemini-3.5-flash-lite, zhipu/glm-5.4, zhipu/glm-4.5, nvidia/nvidia/nemotron-3.5-lightning-30b-a3b

| Provider | Model | Metadata | Streaming | Tool call | Write intent | Error classified | First token ms | Chunks | Error |
|---|---|---|---|---|---|---|---:|---:|---|
| groq | openai/gpt-oss-120b | PASS | PASS | PASS | PASS | PASS | 283 | 49 |  |
| groq | openai/gpt-oss-20b | PASS | PASS | PASS | PASS | PASS | 133 | 59 |  |
| openrouter | openai/gpt-4o-mini | PASS | PASS | PASS | PASS | PASS | 771 | 46 |  |
| openrouter | z-ai/glm-5.3:free | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | rate_limited 429 provider_http_429 Provider returned error |
| openrouter | particle-ai/particle-1:free | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | rate_limited 429 provider_http_429 Provider returned error |
| gemini | gemini-3.8-flash | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | http_503 503 provider_http_503 This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later. |
| gemini | gemini-3.5-flash-lite | PASS | PASS | PASS | PASS | PASS | 808 | 2 |  |
| zhipu | glm-4.7-flash | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | rate_limited 429 provider_http_429 该模型当前访问量过大，请您稍后再试 |
| zhipu | glm-5.4 | PASS | PASS | PASS | PASS | PASS | 2346 | 293 |  |
| zhipu | glm-4.5 | PASS | PASS | PASS | PASS | PASS | 632 | 64 |  |
| nvidia | nvidia/nemotron-3.5-lightning-30b-a3b | PASS | PASS | PASS | PASS | PASS | 293 | 105 |  |
| nvidia | openai/gpt-oss-20b | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | model_unavailable 410 provider_http_410 |
| nvidia | moonshotai/kimi-k3.1-pro | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | timeout provider_timeout |
| volcano | doubao-seed-1.6-flash | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | model_unavailable 404 provider_http_404 The model or endpoint doubao-seed-1.6-flash does not exist or you do not have access to it. Request id: 021798397780949d20024ba460e1490da41fba16304e610145b8f |
| volcano | doubao-seed-1-6-251015 | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | model_unavailable 404 provider_http_404 The model or endpoint doubao-seed-1-6-251015 does not exist or you do not have access to it. Request id: 021798397781291d20024ba460e1490da41fba16304e610bb7043 |
| deepseek | deepseek-chat | FAIL | FAIL | FAIL | FAIL | PASS | - | 0 | auth provider_key_missing |
| qwen | qwen-plus | FAIL | FAIL | FAIL | FAIL | PASS | - | 0 | auth provider_key_missing |
| openai | gpt-4.1-mini | FAIL | FAIL | FAIL | FAIL | PASS | - | 0 | auth provider_key_missing |
| huggingface | openai/gpt-oss-120b | PASS | FAIL | FAIL | FAIL | PASS | - | 0 | auth 403 provider_http_403 {"error":"This authentication method does not have sufficient permissions to call Inference Providers on behalf of user Tian1300"} |
| anthropic | claude-3-5-haiku-latest | FAIL | FAIL | FAIL | FAIL | PASS | - | 0 | auth provider_key_missing |

## Tool calls observed

- groq/openai/gpt-oss-120b: [{"name":"workspace_exec","arguments":{"commands":["mkdir -p docs","git status"],"fileWrites":[{"content":"exec loop probe 2026-12-27","path":"docs/exec-loop-probe-20261227.md"}]}}]
- groq/openai/gpt-oss-20b: [{"name":"workspace_exec","arguments":{"commands":["mkdir -p docs","git status"],"fileWrites":[{"content":"exec loop probe 2026-12-27","path":"docs/exec-loop-probe-20261227.md"}]}}]
- openrouter/openai/gpt-4o-mini: [{"name":"workspace_exec","arguments":{"commands":["mkdir -p docs","git status"],"fileWrites":[{"path":"docs/exec-loop-probe-20261227.md","content":"exec loop probe 2026-12-27"}]}}]
- openrouter/z-ai/glm-5.3:free: []
- openrouter/particle-ai/particle-1:free: []
- gemini/gemini-3.8-flash: []
- gemini/gemini-3.5-flash-lite: [{"name":"workspace_exec","arguments":{"fileWrites":[{"content":"exec loop probe 2026-12-27","path":"docs/exec-loop-probe-20261227.md"}],"commands":["mkdir -p docs","git status"]}}]
- zhipu/glm-4.7-flash: []
- zhipu/glm-5.4: [{"name":"workspace_exec","arguments":{"commands":["mkdir -p docs","git status"],"fileWrites":[{"path":"docs/exec-loop-probe-20261227.md","content":"exec loop probe 2026-12-27\n"}]}}]
- zhipu/glm-4.5: [{"name":"workspace_exec","arguments":{"commands":["mkdir -p docs","git status"],"fileWrites":[{"path":"docs/exec-loop-probe-20261227.md","content":"exec loop probe 2026-12-27\n"}]}}]
- nvidia/nvidia/nemotron-3.5-lightning-30b-a3b: [{"name":"workspace_exec","arguments":{"commands":["mkdir -p docs","git status"],"fileWrites":[{"path":"docs/exec-loop-probe-20261227.md","content":"exec loop probe 2026-12-27"}]}}]
- nvidia/openai/gpt-oss-20b: []
- nvidia/moonshotai/kimi-k3.1-pro: []
- volcano/doubao-seed-1.6-flash: []
- volcano/doubao-seed-1-6-251015: []
- deepseek/deepseek-chat: []
- qwen/qwen-plus: []
- openai/gpt-4.1-mini: []
- huggingface/openai/gpt-oss-120b: []
- anthropic/claude-3-5-haiku-latest: []
