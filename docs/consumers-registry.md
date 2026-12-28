# Secret 使用方清单

只记变量名与使用方，不记值。动任何 Secret 前先查此表，并按
docs/INVARIANTS.md 铁律十二先报方案等用户批准。未在此表登记的
使用方视为未知，查清前不动。

## 外部使用方（动了会断外部客户端）

| 变量 | 所在 Worker | 使用方 |
|---|---|---|
| MCP_DISPATCH_TOKEN_SECONDARY | my-github-mcp | ChatGPT Connector（静态令牌）、Muse 直写脚本、GPT/谷歌执行号 |
| MCP_DISPATCH_TOKEN | my-github-mcp、openmanus-v2 | openmanus-v2 服务端调 MCP、内部自检 relay |
| DIRECT_MAIN_WRITE_APPROVALS | my-github-mcp | Muse 直写、GPT/谷歌执行号（批准凭据明文在用户本地 credentials 目录） |
| MCP_VERIFY_TOKEN | my-github-mcp | 外部只读验证（仅 tools/list） |

## 内部使用方

| 变量 | 所在 Worker | 使用方 |
|---|---|---|
| GATEWAY_GITHUB_TOKEN | my-github-mcp、openmanus-v2 | 服务端 GitHub 写操作、blob 创建 |
| GITHUB_APP_PRIVATE_KEY / GITHUB_APP_CLIENT_SECRET | openmanus-v2 | GitHub App 授权与 installation token |
| CF_ACCESS_CLIENT_SECRET / RUNNER_ACCESS_CLIENT_SECRET | openmanus-v2、Runner | Runner 事件回传的 Access 服务令牌 |
| GIT_OPS_RELAY_HMAC_SECRET | my-github-mcp、relay workflow | git_ops 签名信封 |
| CLOUDFLARE_API_TOKEN / CF_API_TOKEN | CI、openmanus-v2 | 部署与 Cloudflare API |
| GROQ_KEYS、OPENROUTER_KEYS、GEMINI_KEYS、ZHIPU_KEYS、NVIDIA_KEYS、VOLCANO_KEYS、HUGGINGFACE_KEYS、GITHUB_MODELS_TOKEN、COZE_*、DIFY_*、TOTER_* | openmanus-v2 | 模型池各 provider（内部调用，外部不持有） |
| OPENAI_KEYS、DEEPSEEK_KEYS、QWEN_KEYS、ANTHROPIC_KEYS | openmanus-v2 | 模型池（当前未配置） |

## 事故记账

2026-12-27 晚 MCP_DISPATCH_TOKEN_SECONDARY 与
DIRECT_MAIN_WRITE_APPROVALS 被临时覆盖后删除、重新 provision，
旧值不可恢复；ChatGPT Connector 持旧 secondary 的影响当时未
识别。此后 Secret 只读，先批后动。
