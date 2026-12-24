# 聚合体 V2 项目架构（干净重建版）

基线来源：Google Drive「openmanus-gateway｜主架构链路｜main 5f70cc83」全部 38 份文档。
注：ACCEPTANCE(314KB)、TOOL-POLICY(124KB)、PROJECT-MEMORY(120KB) 等超大文档读取尾部截断，架构结论取自已读部分与多文档交叉一致内容。

## 一、产品定位（不变）
全球化、本地优先、BYOA 的多 Agent 平台。用户连接自己有权使用的多品牌 AI 账户/API Key/本地 Runtime，
由唯一 Total Agent 统筹规划、分工、交接、互审、验证、交付。
不转售 Token、不池化用户 Key、网页订阅不等于 API 权限、禁止 Cookie/会话抓取。
三层产品：① Universal Agent Engine / Total Agent ② Scenario Agents ③ P7 开发者生态（首发只做非商业分发）。

## 二、旧概念合并表（防堆叠核心）
| 旧名字 | V2 归属 | 说明 |
|---|---|---|
| Total Agent / Universal Agent Engine | orchestrator/ | 唯一根编排 |
| AgentOS | agent/ | 单 Agent 认知内核：上下文、记忆、规划、工具循环 |
| UEAP | contracts/execution-context | 只是执行信封契约，不是模块、不是调度器 |
| Tool Hub | tools/ | 工具目录+生命周期，下载≠安装≠连接≠授权≠启用 |
| Workbench | workbench/ | 代码任务场景：分支、Diff、Preview、PR、审批 |
| Model & Runtime Gateway / BYOA | providers/ | ProviderAccount 账户级路由 |
| Workflow Engine | workflow/ | 唯一状态机、队列、取消、恢复、幂等 |
| Trust & Governance | policy/ + audit/ | 策略决策与审计分离 |
| Knowledge & Observability | memory/ + audit/ 查询 | 记忆与证据查询 |
| 控制塔 | 前端一个页面 | 不是后端系统 |
| ACP / Agent Network / Marketplace | 砍掉 | 历史定位，已被取代，P7 再议 |

## 三、仓库目录（单文件上限 500 行，CI 强制）
```
src/
  index.ts            # Worker 入口，只做路由分发
  contracts/          # execution-context、manifest、event schema（版本化）
  identity/           # 登录(Email/Google/Apple)、租户、飞书绑定
  policy/             # 唯一 Policy Decision：tenant/user/project/task/repo/ref/path/network
  audit/              # Audit Core 事件写入 + Evidence Ledger 查询
  workflow/           # 任务状态机、队列、锁(DO)、取消/恢复/checkpoint
  orchestrator/       # Total Agent：拆解、分工、handoff、互审、预算、停止
  agent/              # 单 Agent 循环：ContextBuilder、记忆读取、工具选择
  providers/          # Provider/ProviderAccount/AuthGrant/CredentialRef/Model/Runtime
  tools/              # 工具注册表、Capability 门禁、MCP 适配
  workbench/          # GitHub App、临时分支、Diff、Preview、PR、合并 CAS
  memory/             # 用户/项目记忆，user+repo 隔离
  channels/           # Web / 飞书 / OpenAI兼容API / Dify / Cron 入口适配器
frontend/             # 组件化，禁止单文件 HTML 堆 JS
tests/                # 与模块同构，L1单元 L2集成 L3真实外部 L4浏览器真机
AGENTS.md             # 治理规则（见第八节）
```

## 四、唯一状态机（全入口共用，禁止第二套）
任务：RECEIVED → CONTEXT_BOUND → PLANNED → AUTHORIZED → ASSIGNED → EXECUTING
      → VERIFYING → AWAITING_APPROVAL → DELIVERED
终态：FAILED / BLOCKED / CANCELLED / TIMED_OUT / PARTIALLY_DELIVERED
Workbench 子链：created → generated → pending → verifying → verified
      → previewing → awaiting_approval → committed / discarded
规则：服务端校验迁移；事件只记录事实不替代状态机；子任务独立 task_id 继承 correlation_id；
取消/超时/撤权传播到子任务与运行中工具；恢复产生新事件不覆盖历史。

## 五、执行信封（UEAP 契约，服务端注入，客户端不可覆盖）
身份 tenantId/userId/actorId/actorType/authnMethod；
任务 projectId/taskId/parentTaskId/correlationId/agentRunId；
授权 policyDecisionId/capabilitySet/resourceScope/approvalRef；
控制 deadline/budget/cancelSignal/idempotencyKey；
证据 traceId/eventId/schemaVersion/evidenceRefs。
请求体里的 user/account/repo/ref/path 一律无身份效力。

## 六、权限与安全（P0 起横切）
- Default Deny、最小权限、fail-closed；授权检查在任何读历史/写状态/加锁/外部请求之前。
- 风险分级 R0只读 R1可逆写 R2有影响写 R3高风险；R2/R3 先审计后副作用。
- 审批绑定：用户+主体+项目+action+resource+ref+参数摘要+fingerprint+过期+一次性nonce，任一变化失效。
- 凭据：强制加密、密钥版本/轮换、缺密钥 fail-closed，禁止明文降级（飞书旧 seal 模式禁用）。
- Provider 逐家核条款：SIWC/Vertex ADC 只留本地；Meta/Z.ai 等未获书面授权保持 disabled。
- 出网：exact host allowlist、仅 HTTPS、逐跳重定向校验、拒 private host、无 EGRESS 不回退 global fetch。
- GitHub App 最小权限：Actions RW + Contents RO + Metadata RO；Installation∩用户选择，撤销即剔除。
- Secret 只进 Secrets；日志/PR/Artifact 全程脱敏+canary 扫描。

## 七、建设顺序（P0–P7，每阶段验收门）
P0 底座：身份、执行信封、Policy、Audit、状态机、凭据隔离 → 验收：跨租户/跨任务/篡改在副作用前被拒。
P1 编排：Total Agent + 首个真实 Workbench 任务闭环（只读双模型协作不算完成）。
P2 模型网关：ProviderAccount 账户级路由、同授权集内有界 fallback。
P3 工具：目录 H1 → 受控安装 H2 → 按任务选工具 H3。
P4 工作流：队列、checkpoint、崩溃恢复、重放幂等。
P5 治理深化：统一审计查询、撤权传播、成本配额。
P6 知识：记忆治理、证据回放、质量/成本观测。
P7 生态：Manifest/Capability、签名、Registry、非商业分发。支付：Paddle USD 订阅先行，Credits 后置单独批准。

第一版只做主链：聊天 → Code 任务 → 临时分支 → PR → awaiting_approval → 批准合并。
主链验收前不做 P3 以后任何东西。

## 八、AGENTS.md 治理规则（写死）
1. 工具与能力一次加全，禁止只加几个导致返工。
2. 新逻辑替代旧逻辑必须删旧，PR 描述逐项列删除的旧函数与行数；禁止新旧并存、禁止兼容层堆叠。
3. 单文件上限 500 行，超限 CI 红。
4. 一个 PR 修完整条链，禁止单点补窟窿。
5. 没真实链接/SHA/Run 证据等于没干；SKIPPED/BLOCKED/NOT_RUN 不许报 PASS。
6. 合并 main、生产部署、Secret 变更各自等用户批准，互不替代。
7. 改大文件走服务端 patch（查找替换唯一命中），禁止整文件上传。
8. 登记/状态一律按 user+repo+task_id 键控，禁止单槽覆盖。
9. 四模式（Direct/Plan/Code/Agent）统一大文件读取：Blob API 分片+行段证据。
10. 新对话授权清零，证据与批准重新提供。

## 九、旧仓库处置
冻结为历史资产与取证来源，不删、不再投入。已核销可复用语义（ContextBuilder、飞书绑定、
Capability 门禁、Manifest、结构化输出、Secret Canary）按契约重写，不搬代码。
PR #2440（Git Data+patch_file）可合并部署供旧仓库过渡，V2 不依赖它。

## 十、GitHub App 用户授权底座（V2）

- 仅授权底座可直接调用 GitHub REST：App 身份校验、OAuth code exchange、用户可见 Installation 枚举、Installation 校验/Token 签发、Installation 实时仓库范围读取。禁止用此例外读取或写入仓库文件、分支、Actions、PR、评论；这些任务操作仍只走 `MY_GITHUB_MCP`。
- `CONNECTIONS` Durable Object 按 V2 用户保存 Installation 元数据和一次性 OAuth state；state 10 分钟过期并单次消费。App 私钥与 Client Secret 只存 Cloudflare Worker Secrets；Installation Token 仅在 Worker isolate 内存缓存，到期前 60 秒重新签发；OAuth user token 只用于 callback 身份/Installation 发现，不持久化。
- GitHub Installation 的实时仓库范围是上限；V2 产品内选择必须是实时范围的子集。新增仓库先出现在列表、默认不自动选中；GitHub 移除的仓库在下一次实时回读后立即消失并从产品选择中剔除。
- “重新选择仓库”必须打开 `https://github.com/settings/installations/{installation_id}`；回到 V2 或页面重新可见时自动重新回读，不得只 PUT 本地列表。
- 本地解绑只删除 V2 用户绑定，不卸载 GitHub App；GitHub 卸载由用户在 GitHub Installation 设置页完成，之后 V2 实时校验必须拒绝该 Installation。
- 本阶段只建立授权底座；任务链继续使用现有服务端 MCP 凭据。任务链切换和旧凭据退役分别作为后续阶段，单独验收与批准。
