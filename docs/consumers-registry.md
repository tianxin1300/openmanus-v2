# Secret 使用方清单

只记变量名与使用方，不记值。动任何 Secret 前先查此表，并按
docs/INVARIANTS.md 铁律十二先报方案等用户批准。未在此表登记的
使用方视为未知，查清前不动。

## 外部使用方（动了会断外部客户端）

| 变量 | 所在 Worker | 使用方 |
|---|---|---|
| MCP_DISPATCH_TOKEN_SECONDARY | my-github-mcp | 内部：Muse 直写脚本；openmanus-v2 以其 MCP_DISPATCH_TOKEN 槽位持有同一现行值调用。外部使用方：无已核实记录（2026-12-28 核实） |
| MCP_DISPATCH_TOKEN | my-github-mcp、openmanus-v2 | my-github-mcp 侧为原值槽位（12-27 未动）；ChatGPT Connector 命中槽位待日志验证，按排除法推定此槽（见下）。openmanus-v2 侧同名槽位持有 secondary 现行值（12-27 同步），内部调用命中 secondary |
| DIRECT_MAIN_WRITE_APPROVALS | my-github-mcp | Muse 直写、GPT/谷歌执行号（批准凭据明文在用户本地 credentials 目录） |
| MCP_VERIFY_TOKEN | 代码有槽位，my-github-mcp 未绑定（2026-12-28 settings 只读核实） | 无使用方，当前不可命中 |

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
旧值不可恢复。2026-12-28 日志核实：ChatGPT 来源请求
12-26 至 12-28 全部 200/202 无 401，且用户未改 Connector 配置，
故其凭据不是已废旧 secondary；verify 槽位未绑定，排除后推定
命中 primary 原值槽位，待槽位日志上线后实证。此后 Secret 只读，
先批后动。
