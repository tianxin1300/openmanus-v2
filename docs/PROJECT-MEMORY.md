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
- 当前 main HEAD：`89b2f058448d78f270c5c90eaad1218661a27ac2`。
- 旧版本文件中的“PR #1 OPEN / 唯一 PR / 只允许 code/v2-p0-foundation 分支”等状态已经过期，不再适用。

## 当前 Cloudflare 实况（已通过 Cloudflare API 读取）
- 账户：当前连接已授权账户 `09ed899db903b3657d82a62425f6afec`。
- V2 Worker `openmanus-v2` 尚不存在，尚无 Worker Version ID，尚未部署。
- V2 专属 Cloudflare Access 应用已创建：ID `6fdabd5d-369c-49e1-83b1-b7d54f9a806f`，域名 `openmanus-v2.tianxinyuan881.workers.dev`。
- Access 应用目前只有邮箱 allow 策略；尚无 Service Token 或 Service Auth 策略。
- 旧 Worker `openmanus-gateway` 的 `GROQ_KEYS` 是可读 `plain_text` binding，UTF-8 长度 56；尚未转移到 V2，禁止记录或输出明文。
- `my-github-mcp` Worker 已部署；当前观察版本 ID `6358280a-50f2-478a-b62f-5d448db876af`。其 MCP HTTP 入口为 `/mcp`，使用 `MCP_DISPATCH_TOKEN` 做服务认证，内部使用其服务端 GitHub 凭据执行工具。
- GitHub Actions 原部署路径曾因 production Environment Secrets 不可写/不可见而失败。不得重复触发该路径。

## 当前实施 PR（临时任务分支）
- 当前实施 PR #5 分支：`work/v2-mcp-service-binding-20261223`，基于 main SHA `89b2f058448d78f270c5c90eaad1218661a27ac2`。
- 目标：V2 Worker GitHub 分支/文件/CI/PR 操作统一经 `MY_GITHUB_MCP` Service Binding 调用 `my-github-mcp` MCP 工具；V2 不保存或读取 GitHub API Token，不直连 GitHub REST API。
- 同一 PR 同步将 GitHub Actions Cloudflare credential-preflight/deploy jobs 标记为禁用，保留工作流定义；L1/UI CI 继续运行。
- 同一 PR 更新 README 与本文件，清除旧版 GitHub Token 配置说明。
- PR #5 已创建并保持 OPEN：[feat(v2): route GitHub execution through my-github-mcp Service Binding](https://github.com/tianxin1300/openmanus-v2/pull/5)。当前 Head：`7fa2c1d6ff5d9f38e695973577efe637fd54c0dc`；等待该 Head 的 PR CI 全绿后按本条授权 squash 合并。
- 生产部署采用 Cloudflare API 直接上传 V2 main 对应构建产物，不经 GitHub Actions 部署 Job。部署前先完成 PR 合并，再部署合并后的 main SHA。

## 唯一执行链与安全约束
- 聊天是唯一用户工作入口；聊天、执行、审批共用同一执行信封、Policy、Audit、任务状态机和 Durable Object 任务记录。
- 主链：Access 身份 → task_id → 项目/仓库绑定与执行信封 → Default Deny Policy → Audit → 临时分支 → 精确文件补丁 → CI 验证 → PR → `AWAITING_APPROVAL`。
- `POST /api/tasks` 只能是同一 orchestrator 的 API 别名，不得形成第二执行器。
- 任务按 authenticated user + repo + task_id 隔离；禁止单槽覆盖。
- 服务端独占验证、PR、审批节点状态写入权。模型只能生成和调整普通计划节点。
- 合并与生产部署分别需要用户明确授权；真实验收 PR 不得自行合并。
- GitHub 操作只允许经 `MY_GITHUB_MCP` Service Binding 和 MCP 工具完成；V2 中禁止 `GITHUB_TOKEN`、直连 GitHub API 和平行旧实现。
- `MCP_DISPATCH_TOKEN`、`AI_API_KEY`、Access Service Token Secret 只能作为 Cloudflare Worker Secrets，不得进源码、Vars、日志、PR、Artifact 或用户可见输出。

## 前端与验证要求
- 输入框上方展示模型动态生成的计划节点；节点数量与标题随任务变化，不得写死步骤或伪造百分比。
- 验证、PR、审批节点由服务端注入。
- 任务运行中输入框保持可用，允许纠偏；提供取消。
- 同一任务显示 Diff、验证证据、PR 和审批状态；刷新后从服务端恢复 task。
- fixture 截图只证明 UI 渲染，不能替代真实后端运行态证据。
- 端到端验收必须由真实 Access 登录后的聊天接口发起，真实创建 task_id、临时分支、文件修改、CI、PR，并终止于 `AWAITING_APPROVAL`；禁止夹具冒充。

## 当前未完成（不得报 PASS）
- V2 Worker 部署、Worker Version ID、静态资源、Durable Object 绑定和 Vars 的 Cloudflare API 部署证据。
- `GROQ_KEYS` → V2 `AI_API_KEY` Secret 转移；只允许报告长度，不得输出明文。
- 为 V2 Access 应用创建 Service Token 和 Service Auth 策略；实测未登录拦截与 Service Token 登录后的 `/api/session` 状态码。
- V2 Service Binding 的生产连通性及 MCP GitHub 工具真实调用。
- 真实聊天端到端任务、CI Run、PR 链接和 `AWAITING_APPROVAL` 状态轨迹。
- 当前实施 PR 的 CI 结果与合并 SHA。

## 后续顺序
1. 完成本 PR：MCP Service Binding 替换直连 GitHub Token 路径；禁用 GitHub Actions 部署 Job；更新文档和测试。
2. 运行 PR CI；所有必需 Job 必须真实 success，SKIPPED/BLOCKED/NOT_RUN 不算 PASS。
3. 在用户本条授权范围内 squash 合并 PR。
4. 使用 Cloudflare API 直接部署合并后的 main：模块、静态资源、Durable Object SQLite classes/migrations、Vars、Service Binding。
5. 从旧 Worker 读取 `GROQ_KEYS`，直接写入 V2 `AI_API_KEY` Secret；仅报告长度。
6. 创建 Access Service Token 和对应 Service Auth policy；凭据只通过 Cloudflare Secret 安全保存，不打印；验证匿名请求被拦截、Service Token 请求成功。
7. 用真实 Access 登录聊天接口发起小任务，验证 MCP 分支/补丁/CI/PR 调用，最终停在 `AWAITING_APPROVAL`，不合并测试 PR。
8. 回读 Cloudflare Worker Version、Secret binding 名称、Access policy、HTTP 状态码、task_id、分支、PR、Run 与状态轨迹；按真实证据更新本文件。

## 授权边界
- 本轮用户已批准：本实施 PR CI 全绿后 squash 合并；随后 Cloudflare API 直接部署、AI Key Secret 转移、Access Service Token 建立/实测及真实端到端小任务。
- 测试 PR 必须保持未合并。除本条明确授权外，不得扩大到旧仓库代码修改、其他生产 Worker 代码改造、生产数据清理或架构范围扩张。
