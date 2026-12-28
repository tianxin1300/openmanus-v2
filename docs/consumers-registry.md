# Secret 使用方清单

只记变量名与使用方，不记值。动任何 Secret 前先查此表，并按
docs/INVARIANTS.md 铁律十二先报方案等用户批准。未在此表登记的
使用方视为未知，查清前不动。

## 外部使用方（动了会断外部客户端）

| 变量 | 所在 Worker | 使用方 |
|---|---|---|
| MCP_DISPATCH_TOKEN_SECONDARY | my-github-mcp | 内部派发，两 Worker 共用：Muse 直写脚本、openmanus-v2 以其 MCP_DISPATCH_TOKEN 槽位持有同一现行值调用。无外部使用方 |
| MCP_DISPATCH_TOKEN | my-github-mcp、openmanus-v2 | my-github-mcp 侧 primary 槽位（Muse 12-27 新做值，用户手动填入 ChatGPT Connector，非 secondary）：外部 ChatGPT Connector 已实证命中（2026-12-28 16:09 CST，UA openai-mcp/1.0.0，4 请求 slot=primary、status=accepted，HTTP 200/202/200/200，requestId 71536857231e3d439c0c12eac9cf9e78 / 65fc7d2e7913e44c185f22d4df0b70ce / e58759e94ca5842c6bbfa792433ab597 / d13b9ed69f159b2aa3b4c5d5d8d61425）。openmanus-v2 侧同名槽位持有 secondary 现行值（12-27 同步），内部调用命中 secondary |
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
旧值不可恢复；primary 为 Muse 新做值，用户手动填入 ChatGPT
Connector。2026-12-28 16:09 CST 真实请求 Worker 日志实证命中
primary 槽位（slot=primary、accepted，4 请求 HTTP
200/202/200/200），与 docs/secrets-inventory.md（2026-12-27
21:10 版）口径一致，冲突解除。secondary 为内部派发两 Worker
共用；verify 未绑定空槽（2026-12-28 Cloudflare settings 只读
实测无此绑定）。涉及用户端配置状态先问用户，不许假设；推定
一律不算数。此后 Secret 只读，先批后动。
