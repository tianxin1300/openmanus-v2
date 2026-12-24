# PROJECT-MEMORY — OpenManus V2

本文件记录 V2 当前事实与后续交付边界。架构规范以 [ARCHITECTURE.md](./ARCHITECTURE.md) 为准；发生冲突时，以用户最新明确指令为准。历史状态必须用 GitHub/Cloudflare 实时证据复核，不能把旧记录当作当前事实。

## 项目身份与范围
- 唯一开发仓库：`tianxin1300/openmanus-v2`；长期收敛分支为 `main`。
- 旧仓库 `openmanus-gateway` 已冻结，只作历史取证与必要的旧凭据读取，不开发、不搬运、不回收其分支。
- BYOA：用户连接自己有权使用的 AI 账户/API Key/本地 Runtime，由唯一 Total Agent 统筹规划、分工、交接、互审、验证、交付。
- 不转售 Token、不池化用户 Key；网页订阅不等于 API 权限；禁止 Cookie、浏览器会话和登录态抓取。
- ACP、Agent Network、Marketplace、Agent Store 本版不做，排到 P7 再议。

## 已合并基线（GitHub 实时核验：2026-12-23）
- PR #1 merged，merge SHA `dc988c41adc6bf3dac9d16521f3d074ed41932cf`。
- PR #2 merged，merge SHA `08a67c1a40bc402994defa57956d0e0de2b277a9`。
- PR #3 merged，merge SHA `2b86f232c0dc31b3902644099a3b771ce6cbb5ce`。
- PR #4 merged，merge SHA `89b2f058448d78f270c5c90eaad1218661a27ac2`。
- PR #5 merged，merge SHA / main HEAD `c46e8628b82616492aba181f38348a7abb3c4b07`。
- PR #5 CI：Run [#51297900715](https://github.com/tianxin1300/openmanus-v2/actions/runs/51297900715)，L1 guardrails 与 UI screenshots 成功；credential-preflight/deploy 为有意禁用的 skipped，不计为通过。
- 旧版记忆中的“PR #1 OPEN / 唯一 PR / 只允许 code/v2-p0-foundation 分支”等状态已经过期，不再适用。

## 当前 Cloudflare 实况（Cloudflare API 回读）
- 账户：`09ed899db903b3657d82a62425f6afec`。
- V2 Worker `openmanus-v2` 已直接部署，来源 main SHA `c46e8628b82616492aba181f38348a7abb3c4b07`。
- Worker Version ID：`f383a07e-7f7c-4bda-94e9-7cf676b3e243`。
- 上传内容：24 个 ES modules、6 个静态资源；6/6 资产上传完成。
- Durable Object：`TASKS` → `TaskRecord`、`AUDIT` → `AuditRecord`，migration tag `v1`，`new_sqlite_classes` 已随版本上传。
- 运行绑定已回读：`ASSETS`、`TASKS`、`AUDIT`、`MY_GITHUB_MCP`；Vars 包含 `PROVIDER=groq`、`AI_MODEL=openai/gpt-oss-120b`、Access Team Domain/AUD、`AUTH_ALLOWED_REPOS=tianxin1300/openmanus-v2`。
- V2 专属 Cloudflare Access 应用：ID `6fdabd5d-369c-49e1-83b1-b7d54f9a806f`，域名 `openmanus-v2.tianxinyuan881.workers.dev`。当前仍只有邮箱 allow policy，尚无 Service Token/Service Auth policy。
- 旧 Worker `openmanus-gateway` 的 `GROQ_KEYS` 是可读 `plain_text` binding，UTF-8 长度 56；尚未转移到 V2，禁止记录或输出明文。
- V2 Worker 当前 Secret 列表为空；`AI_API_KEY` 与 MCP 调用所需 `MCP_DISPATCH_TOKEN` 均未写入。
- `my-github-mcp` Worker 仍为已核查的现有生产 Worker；其原 `MCP_DISPATCH_TOKEN` 和旧 Gateway 连接未修改。不能从 Cloudflare API 读取其 secret 明文。
- V2 的 `MY_GITHUB_MCP` Service Binding 已部署，但 V2 尚无可用的 MCP dispatch secret，真实 MCP 工具调用尚未验证。

## GitHub MCP Service Binding 实施
- PR #5 [feat(v2): route GitHub execution through my-github-mcp Service Binding](https://github.com/tianxin1300/openmanus-v2/pull/5) 已合并。
- V2 `src/tools/github.mjs` 的直接 GitHub REST/token 实现已替换为 MCP `tools/call`：`get_branch`、`get_commit`、`get_tree`、`get_file`、`create_branch`、`patch_file`、`create_file`、`list_runs`、`list_run_jobs`、`create_pr`。
- `wrangler.toml` 的 `MY_GITHUB_MCP` Service Binding 指向 `my-github-mcp` production environment。
- V2 不再读取 `GITHUB_TOKEN`，不再直连 GitHub REST API；旧实现函数和读写路径已删除，不留兼容层。
- `tests/l1/github-mcp.test.mjs` 覆盖 MCP Service Binding 调用、分支/补丁/CI/PR 流程和 fail-closed。
- README 已说明 V2 GitHub 操作走 MCP Service Binding。

## GitHub Actions 部署路径
- Actions 继续运行 L1 tests、行数检查、secret scan 和 UI screenshots。
- `credential-preflight` 与 `deploy` jobs 在 PR #5 中显式设置 `if: false` 并保留说明，避免 GitHub Environment Secrets 写入通道未恢复时反复失败。
- 生产部署由已授权的 Cloudflare API 直接执行，不经过 GitHub Actions deploy job。

## 唯一执行链与安全约束
- 聊天是唯一用户工作入口；聊天、执行、审批共用同一执行信封、Policy、Audit、任务状态机和 Durable Object 任务记录。
- 主链：Access 身份 → task_id → 项目/仓库绑定与执行信封 → Default Deny Policy → Audit → 临时分支 → 精确文件补丁 → CI 验证 → PR → `AWAITING_APPROVAL`。
- `POST /api/tasks` 只能是同一 orchestrator 的 API 别名，不得形成第二执行器。
- 任务按 authenticated user + repo + task_id 隔离；禁止单槽覆盖。
- 服务端独占验证、PR、审批节点状态写入权。模型只能生成和调整普通计划节点。
- 合并与生产部署分别需要用户明确授权；真实验收 PR 不得自行合并。
- 任务级 GitHub 仓库操作只允许经 `MY_GITHUB_MCP` Service Binding 和 MCP 工具完成；唯一直接 GitHub REST 例外是 GitHub App OAuth/Installation 身份、Token 与实时范围读取。禁止直连仓库文件、分支、Actions、PR、评论 API，也禁止 `GITHUB_TOKEN` 和平行任务实现。
- `MCP_DISPATCH_TOKEN`、`AI_API_KEY`、Access Service Token Secret 只能作为 Cloudflare Worker Secrets，不得进源码、Vars、日志、PR、Artifact 或用户可见输出。

## 当前未完成（不得报 PASS）
- Cloudflare 工具安全检查拦截了本轮将 MCP dispatch token 与旧 `GROQ_KEYS` 转写为 Worker Secrets 的组合写入操作；调用在执行前被拦截，未产生任何 Secret 写入。不得绕过该拦截。
- `AI_API_KEY` 未设置；旧 `GROQ_KEYS` 长度 56 仍在旧 Worker。
- V2 `MCP_DISPATCH_TOKEN` 未设置，V2 → `my-github-mcp` 的真实 MCP 工具调用未验证。
- Access Service Token 与 `non_identity`/Service Auth policy 尚未创建。
- 匿名请求拦截状态码、Service Token 请求的 `/api/session` 状态码尚未实测。
- 真实聊天端到端任务尚未运行；没有 task_id、临时分支、任务 CI Run、测试 PR 或 `AWAITING_APPROVAL` 状态轨迹。
- 当前 Worker 已部署但尚不能作为已验收的可用 V2 服务。

## 后续顺序
1. 通过受支持且安全的 Cloudflare Secret 写入操作，写入 `AI_API_KEY`（来源 `GROQ_KEYS`，只报告长度）及独立的 V2 MCP dispatch secret；不得更改或暴露现有 host connector/旧 Gateway token。
2. 验证 V2 → `my-github-mcp` Service Binding 的 MCP 工具调用；必要时使用独立 V2 服务认证凭据，保留现有连接器认证不变。
3. 创建 V2 Access Service Token 和对应 Service Auth policy；Secret 只存 Cloudflare Secret，不打印。
4. 实测匿名请求被 Access 拦截、Service Token 请求的 `/api/session` 返回 200，并回读 Worker Version/绑定/策略。
5. 用真实 Access 登录聊天接口发起小任务，验证 MCP 分支/补丁/CI/PR 调用，最终停在 `AWAITING_APPROVAL`，不合并测试 PR。
6. 按真实证据更新本文件，列出 task_id、分支、PR、Run、状态轨迹和所有未完成项。

## 授权边界
- 本轮用户已批准：PR #5 CI 全绿后 squash 合并；Cloudflare API 直接部署 V2；读取旧 `GROQ_KEYS` 并写入 V2 `AI_API_KEY` Secret；配置 MCP Service Binding；创建/实测 Access Service Token；真实端到端小任务。
- 测试 PR 必须保持未合并。除本条明确授权外，不得扩大到旧仓库代码修改、旧 Gateway/MCP 原有认证 Secret 轮换、生产数据清理或架构范围扩张。

## GitHub App 授权底座迁移（阶段一，PR 待验收）
- 目标 App：现有 `openmanus-gateway-app`，不新建 App；V2 仅新增 OAuth/Installation 授权底座。
- 直接 GitHub REST API 的唯一例外限于 App/OAuth/Installation/Token/实时仓库范围；仓库内容、分支、Actions、PR、评论仍走 `MY_GITHUB_MCP`。
- V2 `CONNECTIONS` DO 保存 user-scoped Installation 元数据和短时单次 OAuth state；OAuth user token 不落库，Installation Token 仅 isolate 内存缓存；App 私钥/Client Secret 只存 Cloudflare Secrets。
- GitHub 实时 Installation 范围为上限；新增仓库出现但默认不选，移除仓库立即从产品范围剔除；产品内二次选择不得超出实时范围。重新选择按钮打开 GitHub `settings/installations/{id}`，返回时自动刷新。
- 本阶段不切换任务链，旧 MCP 服务端凭据不动；任务链切换与旧 Token 退役各自另行验收、批准。
- 用户需自行完成：增加 V2 Callback URL、生成新的 App 私钥/Client Secret 并填入 V2 Secrets、把 `tianxin1300/openmanus-v2` 加入现有 Installation。禁止在聊天提供私钥或 Secret。

