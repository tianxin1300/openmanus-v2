# 对话工作流十三项约束审计与待解决清单

- **文档状态：** ACTIVE / 待解决清单
- **审计基准分支：** `main`
- **审计基准 Head：** `acd6a90853aef2683ce3d0cc81941397718130a1`
- **基准提交时间：** 2026-12-27T00:37:06Z
- **审计范围：** 对话工作流约束是否由服务端、Actions、MCP、仓库模板或脚本强制执行；重点判断模型能否绕过。
- **审计性质：** 只读代码与运行证据审计；本文件为审计记录，不代表缺口已修复。
- **维护规则：** 本文正文采用追加式维护。不得删除、改写或缩减本次审计原文、证据链、绕过分析、六层实施边界及验收标准。修复一项时，只能在对应项的「状态更新记录」追加带 Head SHA、PR、Run、文件行号和测试结果的记录，并更新顶部状态栏/当前状态字段。若历史判定需改变，必须追加新证据和「判定变更记录」，保留原判定及其依据；禁止凭模型记忆改判。
- **重要限制：** 本文的「硬约束」只表示代码路径实际拒绝违规行为，不表示测试覆盖即证明所有生产路径均不可绕过。SKIPPED、BLOCKED、NOT_RUN 不计 PASS。

## 执行优先级分层与主线规则

**本次分层基准：** `main`，Head `4b9aec8266c593dc475b103ad34c600e074441c8`（2026-12-27）。本节定义十三项约束的实施顺序；不改写各项原始约束、历史判定和既有证据。

### P0：治病项，先修先验收

**P0 项目：3、4、8、11、12、13。**

| 项目 | 优先级 | 约束 | 当前状态 | 执行要求 |
|---|---|---|---|---|
| 3 | P0 | 工具白名单 | PARTIAL / OPEN | 优先修复工具授权、执行边界及 Relay/Runner 契约；未知能力必须 fail-closed。 |
| 4 | P0 | 强制验证 | PARTIAL / OPEN | 优先补齐服务端交付门禁、真实资源读回和失败阻断。 |
| 8 | P0 | 并发互斥 | PARTIAL / OPEN | 优先完成租约可靠性、排队/接管及过期 owner 写入隔离。 |
| 11 | P0 | 生产复现验收 | NOT IMPLEMENTED / OPEN | 建立真实用户路径的生产验收，不以 CI、mock 或 Smoke 单项替代。 |
| 12 | P0 | 幂等 | PARTIAL / OPEN | 优先贯通对话创建、任务派发、Runner 派发及 Claim 回传的端到端幂等。 |
| 13 | P0 | 执行链完整性 | PARTIAL / OPEN | 优先保证消息→任务→派发→回传→交付的 ID 连续性和服务端事件重放。 |

**P0 验收门槛：以生产实测为最终依据。** 每项必须在对应修复进入生产后，沿真实用户操作路径验证，并记录生产版本/部署 SHA、任务与请求关联 ID、真实资源读回、实际结果、失败/拒绝场景及可复核日志。CI、单元测试、mock、静态检查和部署 Smoke 是必要的辅助证据，但不能单独将 P0 判为通过。生产路径未执行或证据不完整时，状态必须保持 OPEN / BLOCKED / NOT_RUN，不得标记 VERIFIED。六项 P0 必须逐项通过，不能以其中一项通过替代其他项目。

### P1：入仓排队，暂不启动

**P1 项目：1、2、5、6、7、9、10。**

| 项目 | 优先级 | 约束 | 当前状态 | 排队要求 |
|---|---|---|---|---|
| 1 | P1 | 任务拆分 | PARTIAL / OPEN | 保留问题、证据和验收要求；P0 全部生产验收通过前不启动实现。 |
| 2 | P1 | 结构化输出 | NOT IMPLEMENTED / OPEN | 保留问题、证据和验收要求；P0 全部生产验收通过前不启动实现。 |
| 5 | P1 | 文件化记忆 | NOT IMPLEMENTED / OPEN | 保留问题、证据和验收要求；P0 全部生产验收通过前不启动实现。 |
| 6 | P1 | 失败回滚 | PARTIAL / OPEN | 保留问题、证据和验收要求；P0 全部生产验收通过前不启动实现。 |
| 7 | P1 | 秘密隔离 | PARTIAL / OPEN | 保留问题、证据和验收要求；P0 全部生产验收通过前不启动实现。 |
| 9 | P1 | 超时熔断 | PARTIAL / OPEN | 保留问题、证据和验收要求；P0 全部生产验收通过前不启动实现。 |
| 10 | P1 | 证据留存 | PARTIAL / OPEN | 保留问题、证据和验收要求；P0 全部生产验收通过前不启动实现。 |

P1 在 P0 阶段仅允许维护现有问题描述、证据和排队记录；不得启动 P1 的功能开发、独立 PR 或以 P1 工作分散 P0 修复资源。P0 六项全部取得生产实测证据并逐项转为 VERIFIED 后，才可启动 P1；启动顺序和范围届时再按主线实际风险确定。

### 主线目标与治理边界

- **主线目标：对话不丢、任务能跑完。** 优先保证对话连续持久化、任务可执行、可恢复并能到达真实交付结果。
- 治理的作用是保障主线修复安全、可验证、可审计；不得以补齐 P1、完善非关键文档或无关治理事项作为 P0 修复的前置条件，不得让治理流程拖延对话丢失、任务无法执行/完成等 P0 缺陷的修复。
- P0 修复应沿现有唯一执行链推进，优先复用现有实现并完成端到端闭环；不得为赶进度另建第二条调用链或平行状态源。
- “治理不得阻塞主线修复”不等于跳过必要的安全门禁、当前 Head 验证或用户授权。合并 main、生产部署、Secret 变更、破坏性操作和核心架构变更仍分别遵守既有授权边界。
- 本优先级只调整实施先后，不改变任何项目当前的实现判定；没有生产证据的 P0 项不得因为排在前面而自动视为通过。

---

## 0. 审计摘要

整体结论：**十三项整体验收不通过**。现有工作台并非纯提示词驱动，已有任务状态机、Policy、MCP 写操作审批、工作区命令校验、编辑前快照、局部幂等、分层超时和生产 Smoke 等真实实现；但这些实现尚未组成完整的、不可被模型绕过的统一工作流约束。

| # | 优先级 | 约束 | 当前判定 | 模型绕过阻断 | 跟踪状态 |
|---|---|---|---|---|---|
| 1 | P1 | 任务拆分 | 部分 | 不完整；模型仍可影响模型步骤和范围 | OPEN |
| 2 | P1 | 结构化输出 | 未实现 | 无统一交付 Schema/终态门禁 | OPEN |
| 3 | P0 | 工具白名单 | 部分 | 有仓库/命令/审批门禁，未知工具和执行环境边界不完整 | OPEN |
| 4 | P0 | 强制验证 | 部分 | 有局部证据门禁和生产 Smoke，未统一覆盖交付 | OPEN |
| 5 | P1 | 文件化记忆 | 未实现 | 主要依赖文档和人工接手习惯 | OPEN |
| 6 | P1 | 失败回滚 | 部分 | 有工作区快照/回滚，失败自动恢复不完整 | OPEN |
| 7 | P1 | 秘密隔离 | 部分 | 有 Secret Scan/日志脱敏，输入到模型上下文前隔离不完整 | OPEN |
| 8 | P0 | 并发互斥 | 部分 | 有分支 owner 锁，但缺合格 TTL/心跳/排队 | OPEN |
| 9 | P1 | 超时熔断 | 部分 | 有多层超时，缺统一配置和全局硬截止闭环 | OPEN |
| 10 | P1 | 证据留存 | 部分 | Actions 有日志和资源查询，缺每次交付统一证据包 | OPEN |
| 11 | P0 | 生产复现验收 | 未实现 | Smoke 不等于真实用户任务完整链路 | OPEN |
| 12 | P0 | 幂等 | 部分 | 对话 turn、Claim Batch、Relay 各有局部处理，端到端不统一 | OPEN |
| 13 | P0 | 执行链完整性 | 部分 | task 存储与事件回放已存在；全链 ID 强制关联、断链 fail-closed、前端纯事件重放尚未证明 | OPEN |

### 基准版本和运行证据

1. 当前 main 为 `acd6a90853aef2683ce3d0cc81941397718130a1`，父提交为 `86e746eabf966d8b057e0e178c4894cc7c295ddc`。PR #116 已进入 main。
2. 当前 main 分支 API 返回 `protected=false`，即 GitHub Branch Protection 未启用。不能把应用层 Policy 等同于 GitHub 分支保护。
3. Actions Run [52032526784](https://github.com/tianxin1300/openmanus-v2/actions/runs/52032526784)：主线自动部署 SUCCESS。现有运行记录显示 L1 Guardrails、MCP 校验和 Secret Scan 成功；MCP 测试日志为 94/94 PASS、0 skipped；部署后 Access 匿名请求 HTTP 302、认证请求 HTTP 200；任务索引查询 HTTP 200，但返回 tasks_length=0。该证据只证明该次部署与对应 Smoke，不证明真实用户任务端到端完成。
4. Actions Run [52032988990](https://github.com/tianxin1300/openmanus-v2/actions/runs/52032988990)：同一 Head 的受控 Relay Run FAILURE，错误为 `relay_workspace_branch_scope_denied`。这是 Runner/Relay 分支范围契约不一致的实际失败证据。
5. Run 52032526784 的 rollback Job 因部署 Smoke 成功而 SKIPPED。该状态只表示没有触发回滚，不是回滚 PASS，也不是回滚失败。
6. 本次审计未修改业务代码、Secrets、生产配置；本文件只记录审计结果和待解决项。

---

## 1. 任务拆分

### 1.1 约束原文（逐字保留）

> 1. 任务拆分
> - 一次只能执行一个原子任务；
> - 每个任务必须有明确入口、预期产出和退出条件；
> - 超出单任务范围的工作必须拆出新任务，禁止临时扩展；
> - 任务执行中不得由模型自行重新规划主目标。

### 1.2 当前判定

**部分。** 服务端状态机限制任务状态转换，且计划生成逻辑识别并保留分支、验证、PR、审批等服务端确定性节点；但没有证据证明创建任务时会冻结不可变的目标、文件范围、入口、产出和退出条件。模型步骤仍可在执行过程被发现逻辑调整，因此不能判为严格原子任务。

### 1.3 证据链（基准 Head）

- `src/contracts/v1/task-state.mjs`：任务状态与允许转换的集中定义；这是状态约束，不等于任务目标范围约束。
- `src/orchestrator/plan.mjs:1-150`：`EXACT_DETERMINISTIC_IDS`、`DETERMINISTIC_TITLE_PATTERNS` 和步骤归一化逻辑识别服务端步骤；没有证明冻结原始目标及允许文件集合。
- `src/orchestrator/runner.mjs`：模型计划/步骤运行路径；需与计划构建逻辑合并审查，不能仅凭 plan 模块判定目标不可变。
- `src/workflow/task-record.mjs:1-200`：TaskRecord 持久化任务状态、事件和 Alarm；当前可见片段没有任务范围冻结契约。
- 当前基准：`acd6a90853aef2683ce3d0cc81941397718130a1`。

### 1.4 绕过能力分析

- 模型可以提出多个模型执行步骤；现有计划逻辑限制了服务端专属步骤，但不是“一次只允许一个原子任务”的完整强制器。
- 文件发现/步骤重排可能改变后续模型步骤；没有不可变 `goal_hash`、`task_scope` 和范围比较门禁。
- 若模型在任务中提出与原始目标不同的新工作，目前不能证明服务端必然要求新建 task_id。
- 任务状态机防止非法状态跳转，但不能阻止在合法 EXECUTING 状态中扩大工作范围。

### 1.5 缺口与最小补充

- 在任务创建时由服务端固化 `goal_hash`、`task_scope`、入口、预期产出、退出条件和允许资源范围。
- 模型步骤仅可引用该范围；任何新增目标、文件或独立交付必须由服务端拒绝，并要求创建新任务。
- 不允许模型写入服务端独占的验证、PR、审批状态。
- 复用现有 TaskRecord、状态机和 Policy，不另建任务存储或第二条执行链。

### 1.6 自动化检查与验收方法

- 测试模型在执行中改写目标、添加无关文件、要求额外功能、把多个独立任务合并时，服务端拒绝范围外操作。
- 测试同一任务的 `goal_hash` 不可被模型工具或补充消息修改。
- 测试新增目标只能产生新的 task_id，旧任务状态和目标不变。
- 证明材料：任务创建记录、执行信封、拒绝事件、对应测试日志和同一 Head 的 CI Run。

### 1.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 2. 结构化输出

### 2.1 约束原文（逐字保留）

> 2. 结构化输出
> - 所有交付物必须符合仓库中预设模板；
> - 禁止自由发挥或自行创造未定义字段；
> - 必填字段缺失、格式错误时视为失败；
> - 不确定性只能写进 uncertainty 字段，不得藏进正文；
> - 输出应能被程序或测试直接解析，不得只依赖人工阅读。

### 2.2 当前判定

**未实现。** 现有事件信封和 Manifest 有版本/字段校验，但未发现覆盖所有任务交付的统一、强制交付 Schema，也未证明任务终态转换会验证固定模板、必填字段、未知字段和 `uncertainty` 字段。

### 2.3 证据链

- `src/contracts/v1/event-schema.mjs`：事件信封结构校验，作用域是事件，不等于最终交付物模板。
- `src/contracts/v1/manifest.mjs`：Manifest 校验，不能据此推导所有交付文本都受约束。
- `src/orchestrator/evidence-gate.mjs`：执行证据检查，未证明统一交付字段 Schema。
- `src/workflow/task-record.mjs:1-200`：任务记录与状态管理；没有证据证明所有终态必须通过交付 JSON Schema。
- `src/orchestrator/tool-loop.mjs:1-180`：工具循环与响应持久化路径；自然语言回复仍然存在。

### 2.4 绕过能力分析

- 模型仍可生成自由文本答复。
- 没有统一的 `uncertainty` 字段契约，不能防止不确定结论被写进正文。
- 事件 Schema 不能替代交付 Schema；测试某一类事件结构正确，不代表 PR 报告、部署报告、审计报告等均可解析。
- 若只在提示词中要求 JSON，模型仍可能漏字段、加字段或输出无法解析内容。

### 2.5 缺口与最小补充

- 在现有 `src/contracts/v1` 中增加版本化交付 Schema，规定任务类型对应模板、必填字段、枚举、类型、未知字段拒绝策略和 `uncertainty`。
- 在服务端进入交付终态前强制校验；校验失败则保持非交付终态并记录可审计错误。
- 模板以仓库文件为准；模型不能自行创建字段或更改 Schema。
- 不引入第二个报告系统，不以提示词解析代替程序校验。

### 2.6 自动化检查与验收方法

- 缺字段、类型错误、未知字段、非法枚举、非法 JSON、uncertainty 缺失或不合规均必须失败。
- 每种交付类型提供合法/非法 fixture。
- 测试确认校验失败不能进入 DELIVERED/AWAITING_APPROVAL 的错误成功路径。
- 证明材料：Schema 文件、服务端调用点、负向测试、同一 Head 的 CI 日志。

### 2.7 状态栏

- **当前判定：** 未实现
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 3. 工具白名单

### 3.1 约束原文（逐字保留）

> 3. 工具白名单
> - 只允许调用已登记的工具；
> - 工具参数、可操作仓库、分支、路径和权限必须受约束；
> - 未经白名单批准的命令、文件操作、网络请求和外部接口一律拒绝；
> - 白名单之外的能力不得靠提示词"绕过去"。

### 3.2 当前判定

**部分。** 仓库范围、部分 MCP 写操作审批、工作区命令校验和 Runner 输入均有真实服务端/Actions 门禁；但动态 MCP 工具挂载、未知工具默认分类、脚本运行时网络能力以及 Relay/Runner 分支规则尚未形成统一白名单闭环。

### 3.3 证据链

- `integrations/my-github-mcp/worker.js`：MCP Worker 的仓库授权与工具入口；应结合真实 tools/list 和服务端鉴权检查。
- `src/tools/mcp-catalog.mjs`：`mountMcpTools`、`classifyMcpTool`、`requiredCapabilityForTool`、写操作分类与读回验证。
- `src/orchestrator/tool-loop.mjs:1-180`：每轮挂载工具并进入工具循环；代码注释明确工具在每个回合挂载，工具可用性不能只靠提示词。
- `src/workspace/command-policy.mjs:1-180`：ALLOWED_BINARIES、危险命令、Shell 元字符、命令长度、批次限制和 Git 子命令限制。
- `src/workspace/runner-stream.mjs:1-150`：Runner claim 参数校验、仓库/分支格式和分支 owner 逻辑。
- `.github/workflows/workspace-runner.yml:1-200`：Runner 对仓库、分支、request_id、只读模式和 timeout_sec 做输入校验。
- `.github/workflows/controlled-workflow-dispatch-relay.yml:130-222`：Relay 输入 Schema、任务 ID、工具调用 ID、HMAC 和路径参数检查。
- Run [52032988990](https://github.com/tianxin1300/openmanus-v2/actions/runs/52032988990)：真实失败 `relay_workspace_branch_scope_denied`，证明 Relay/Runner 分支范围契约有不一致。

### 3.4 绕过能力分析

- 未知 MCP 工具不是一律拒绝；当前分类策略有未知工具归入受写门禁类别的路径，不等价于登记白名单拒绝。
- 允许 `node` 等解释器/运行时命令，不等于对运行时网络出口、脚本能力和所有文件访问实现 OS 级隔离。
- 命令文本检查不能单独阻止脚本内部执行网络请求。
- Runner 允许 read_only=true 的 main 读取路径，而 Relay 当前对分支范围的判定造成真实失败；这说明各层规则尚未统一。
- GitHub Actions workflow_dispatch 输入校验不能替代 Worker 对调用者身份、仓库授权和工具权限的完整校验。

### 3.5 缺口与最小补充

- 将允许工具 ID、参数 Schema、仓库/分支/路径和能力写入唯一服务端白名单；未登记工具 fail-closed。
- 统一 MCP Worker、Gateway、Relay、Runner 的仓库与分支规则；read-only main 与 write branch 分别定义。
- 对脚本/网络出口施加执行环境级限制；不能把正则或提示词当网络沙箱。
- 保留现有 Policy 和审批路径，不增加绕过审批的平行工具入口。

### 3.6 自动化检查与验收方法

- 未登记工具、参数多字段、仓库越权、分支越权、路径穿越、未经批准写操作均返回拒绝。
- 脚本尝试访问未允许网络、读取敏感路径或执行命令时应被执行环境阻断。
- read_only main 允许安全读取；main 写入必须拒绝；code 分支写入须绑定任务和审批。
- 对 Run 52032988990 的失败场景增加回归测试，证明 Relay 与 Runner 契约一致。
- 证明材料：工具白名单、负向测试、Relay/Runner Run 和执行日志。

### 3.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** PR #117
- **状态更新记录：**
  - 2026-12-27，PR #117（基线 `4b9aec8266c593dc475b103ad34c600e074441c8`）：Relay 已调整为 `main + read_only=true` 放行、`main + read_only=false` 拒绝，并拒绝 main patch；Runner 保留 main 只读命令白名单并在 patch 下载前拒绝 main patch。代码：`.github/workflows/controlled-workflow-dispatch-relay.yml`、`.github/workflows/workspace-runner.yml`、`src/workspace/executor.mjs`、`src/workspace/runner-stream.mjs`。对应负向/正向测试已补充。代码 Head `dceea534cc246ce83f108f2ea74eef9fa0fa0d10` 的 CI Run [52041660026](https://github.com/tianxin1300/openmanus-v2/actions/runs/52041660026) 已完成：L1 429/429 PASS、MCP 94/94 PASS、source line gate PASS、secret scan PASS、UI screenshots PASS；独立 workflow validate Run [52041660103](https://github.com/tianxin1300/openmanus-v2/actions/runs/52041660103) PASS。Production credential preflight、production smoke、deploy、rollback 为 SKIPPED，不计 PASS。紧随本记录的文档状态提交会产生新 PR Head，因此必须在新 Head 重跑必要 CI；不得移用上述旧 SHA 结果。

---

## 4. 强制验证

### 4.1 约束原文（逐字保留）

> 4. 强制验证
> - 声称完成前必须运行测试；
> - 必须检查真实资源状态，不得只依赖模型输出；
> - Preview、Deployment、KV、API 等核心资源不可用时不得宣告成功；
> - 验证失败必须阻断交付并触发下一步处理；
> - 验证脚本、真实结果和失败证据均应可复核。

### 4.2 当前判定

**部分。** 有执行证据检查、任务状态门禁、生产部署 Smoke 和部分写操作读回；但不能证明所有交付类型在进入成功终态前都强制具备测试、资源读回和失败处理证据。

### 4.3 证据链

- `src/orchestrator/evidence-gate.mjs`：执行证据门禁；应作为验证证据入口核查。
- `src/orchestrator/tool-loop.mjs:1-180`：工具循环引入 `enforceExecutionEvidence`，并处理写操作及读回。
- `src/tools/mcp-catalog.mjs`：`assertWriteCompletionEvidence`、`verifyMcpWriteReadback` 等写操作证据与读回能力。
- `.github/workflows/ci.yml`：生产部署和 Smoke 实现；当前工作流对生产资源有实际查询。
- `docs/RELEASE-AND-ROLLBACK-POLICY.md:1-61`：明确生产 Smoke 要求匿名 Access 被阻断、真实 Access Token 鉴权和只读任务索引请求。
- Run 52032526784：生产 Access 检查 HTTP 302/200、任务索引 HTTP 200；但任务数为 0，不是完整任务链证据。

### 4.4 绕过能力分析

- CI 测试通过只证明测试执行结果，不证明模型完成用户要求的操作。
- 单一生产 Smoke 不能证明 Preview、KV、所有 API 或所有资源可用。
- 部分工具有读回，普通自然语言交付仍可能缺少统一资源证据。
- 失败处理是否阻断所有交付路径尚无统一服务端终态证据。

### 4.5 缺口与最小补充

- 在任务终态服务端门禁统一检查测试日志引用、真实资源查询、目标 SHA、资源标识、失败证据和状态。
- 对不同任务类型定义所需资源集合；不可用资源状态明确标记 BLOCKED/NOT_RUN。
- 验证失败必须阻止交付，进入有限的失败处理状态，不由模型自行宣告成功。
- 复用 evidence-gate 和现有生产 Smoke，不增加第二套验证编排。

### 4.6 自动化检查与验收方法

- 测试未运行、资源返回错误、资源不存在、结果 SHA 不匹配、证据缺失和 SKIPPED 均不能通过交付门禁。
- 验证失败后断言状态未变为成功终态。
- 真实资源读回必须带请求标识、时间、资源 ID 和响应摘要。
- 证明材料：失败注入测试、真实 Smoke 日志、任务终态记录。

### 4.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 5. 文件化记忆

### 5.1 约束原文（逐字保留）

> 5. 文件化记忆
> - 决策、约束、阶段结稿、差距矩阵和验收标准写入仓库；
> - 模型不得把持久状态仅保存在上下文中；
> - 每次接手任务前先读取现有文件；
> - 文件冲突时，以版本化、可验证的仓库状态为准；
> - 不允许模型凭记忆补写或修改约束。

### 5.2 当前判定

**未实现。** 仓库有项目记忆和政策文档，但没有证据证明每次接手任务时服务端自动读取并验证其版本。记忆 README 明确写明第一阶段未启用持久记忆读写。

### 5.3 证据链

- `docs/PROJECT_MEMORY.md`：项目长期记忆文档；审计时其顶部记录的 main SHA 已落后于当前 main，说明至少该状态字段未自动同步。
- `src/memory/README.md:1`：明确声明任何未来读写都必须经 Policy 授权，且第一阶段没有启用持久记忆。
- `docs/ARCHITECTURE.md`：架构文档。
- `docs/RELEASE-AND-ROLLBACK-POLICY.md:1-61`：发布与回滚约束。
- 当前 main SHA：`acd6a90853aef2683ce3d0cc81941397718130a1`。

### 5.4 绕过能力分析

- 模型可以仅凭当前上下文或既有记忆摘要继续任务，未证明任务启动前必须读仓库权威文件。
- 文档 SHA 变化后，没有自动阻断旧上下文继续执行的证据。
- 文件之间存在冲突时，没有统一的版本优先级校验入口。
- 记忆 README 的“未来”能力不能视为已启用。

### 5.5 缺口与最小补充

- 在任务启动前读取指定权威文档和项目状态文件，记录文件路径、Blob SHA/commit SHA。
- 执行信封保存这些版本引用；无法读取、版本不匹配或必需文件缺失时 fail-closed。
- 决策、阶段结稿、差距矩阵和验收标准按仓库模板追加。
- 不把记忆文件复制进第二个状态存储；不允许模型直接修改受保护约束正文。

### 5.6 自动化检查与验收方法

- 删除或改动必需文件后，新任务启动必须阻断或要求重新读取。
- 测试文档 SHA 不一致时，旧任务上下文不能冒充最新依据。
- 检查每个 TaskRecord 的权威文件版本清单。
- 证明材料：任务启动日志、文件 SHA 清单、缺文件/冲突负向测试。

### 5.7 状态栏

- **当前判定：** 未实现
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 6. 失败回滚

### 6.1 约束原文（逐字保留）

> 6. 失败回滚
> - 每个变更前必须保存可恢复状态；
> - 验证失败时停止继续修补；
> - 代码变更回滚到已知正确提交；数据变更必须有变更前快照和向前修复预案，回滚代码不算恢复；
> - 回滚后记录失败原因、影响范围和恢复状态；
> - 禁止无限重试、反复修补或留下半成品。

### 6.2 当前判定

**部分。** 工作区执行路径有快照和回滚能力，生产发布政策要求保留上一版本；但失联任务回收明确保留分支改动，验证失败后的自动停止/代码回滚/数据恢复没有覆盖所有执行路径。

### 6.3 证据链

- `src/workspace/executor.mjs`：工作区编辑/删除前保存分支快照，回滚后核对 SHA 的实现。
- `src/orchestrator/stale-tasks.mjs:1-116`：`STALE_HEARTBEAT_MS=15min`、`MAX_RUNTIME_MS=60min`；`buildStalePatch` 明确告知已有文件改动仍保留在分支中。
- `scripts/rollback.mjs:1-33`：`rollbackWorker` 和 main 默认使用硬编码 Deployment ID `c4bfe046-b344-425c-9936-5acdbd88d2b3`，不应成为无参数通用回滚目标。
- `docs/RELEASE-AND-ROLLBACK-POLICY.md:1-61`：普通 PR 不应引入不可回滚数据结构；单向数据变化需独立 PR、快照和向前修复方案。
- Run 52032526784：rollback Job 因 Smoke 成功而 SKIPPED；没有真实回滚执行证据。

### 6.4 绕过能力分析

- 工作区快照只覆盖已实现的文件/分支变更路径，不等于 DO/KV/持久化数据都有可恢复快照。
- stale task 变为 FAILED/TIMED_OUT 后，分支已有文件改动保留，可能留下半成品。
- 有回滚脚本不代表验证失败必然调用它。
- 默认 Deployment ID 增加了误回滚到错误目标的风险。
- 若验证失败后模型仍能继续工具调用，停止修补规则就不是硬约束。

### 6.5 缺口与最小补充

- 变更前记录代码 SHA、文件快照和数据资源快照/导出点。
- 失败时服务端停止新副作用，分类为代码变更或数据变更。
- 代码恢复到明确已知正确 SHA；数据变化必须按预案恢复或向前修复并验证，不能只回滚 Worker。
- 回滚记录失败原因、影响范围、目标版本、恢复后资源状态。
- 移除脚本硬编码默认 Deployment ID，要求显式提供并验证目标。
- 对失败重试设置有限次数与熔断；复用当前恢复流程。

### 6.6 自动化检查与验收方法

- 故障注入：写文件后验证失败，检查工具循环立即停止并回滚到快照 SHA。
- 数据变更故障注入：缺少数据快照或向前修复计划时，变更前阻断。
- 错误 Deployment ID、缺失 Deployment ID、恢复后 SHA 不一致必须失败。
- 回滚成功后验证资源读回和状态记录；回滚未触发要记录 NOT_TRIGGERED，不得伪报 PASS。

### 6.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 7. 秘密隔离

### 7.1 约束原文（逐字保留）

> 7. 秘密隔离
> - Token、Secret、密钥不得进入上下文、文件、日志、PR；
> - 出现即失败，回滚；
> - 审计现有工作流、MCP、模板里有没有可能泄露秘密的地方。

### 7.2 当前判定

**部分。** 仓库有高置信度 Secret Scan、Runner 日志脱敏、工具权限限制和平台 Secret Scanning；但没有证据证明用户消息、附件、工具响应在进入模型上下文/持久化前均经过可靠检测和阻断。

### 7.3 证据链

- `scripts/secret-scan.mjs:1-17`：扫描仓库文件中的私钥头、GitHub Token、云密钥和部分凭据字面量；它是静态仓库扫描，不是所有运行时输入的检测器。
- `scripts/runner-log-policy.mjs`：Runner 日志输出策略和脱敏路径。
- `src/orchestrator/tool-loop.mjs:1-180`：工具循环导入 `redactAllSecrets`，应审计其对模型上下文、持久化、异常路径的所有调用点。
- `src/providers/keys.mjs`：Secret 脱敏函数实现。
- Run 52032526784：Secret Scan 输出 `PASS: no high-confidence secret patterns`，只证明该次仓库扫描通过。
- `integrations/my-github-mcp/worker.js`：MCP 工具入口、敏感参数和响应处理范围。

### 7.4 绕过能力分析

- 用户主动把 Token 粘贴到消息或上传附件时，原始内容可能先进入请求处理/模型上下文；没有证据证明入口统一阻断。
- 日志脱敏无法保证模型从未看见秘密。
- 静态扫描规则是有限模式，不能覆盖所有凭据格式、编码、分段或工具返回值。
- Secret 出现后的失败/回滚规则尚未证明对所有路径执行。
- 工作流 YAML、MCP 参数 Schema、模板和 Artifact 也需要扫描；只扫仓库源码不足。

### 7.5 缺口与最小补充

- 在输入、附件提取、工具参数、工具响应、模型上下文构建、持久化、日志、PR 和 Artifact 各边界统一执行 Secret 检测/脱敏策略。
- 对确定的真实凭据 fail-closed；不要把秘密原文写入审计事件或错误日志。
- 扩充扫描范围到工作流、模板、文档、测试夹具、生成 Artifact；测试 Secret 使用明显的假值。
- 不把 Secret 值返回给模型或审计输出；只报告变量名/类型和安全处置状态。

### 7.6 自动化检查与验收方法

- 在消息、附件、MCP 参数、工具响应、异常日志、PR diff 和 Artifact 注入假 Token/私钥。
- 断言秘密字面值不出现在 TaskRecord、模型消息、事件、日志、PR 和 Artifact。
- 命中时断言请求阻断、失败事件脱敏、无后续副作用。
- Secret Scan 的 PASS 只能对应扫描覆盖范围，不得推广为运行时全面隔离。

### 7.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 8. 并发互斥

### 8.1 约束原文（逐字保留）

> 8. 并发互斥
> - 同一仓库、同一分支、同一 Preview，同一时间只跑一个任务；
> - 并行任务必须排队；
> - 锁必须带 TTL 和持有者心跳，持有者死亡自动释放，禁止死锁堵死全队；
> - 审计有没有锁、排队机制，缺了补最小的锁。

### 8.2 当前判定

**部分。** 有 Durable Object 分支 owner 锁与任务内 pending 检查；但分支锁持有时间被设为近似永久值，未发现完整 TTL、持有者心跳和自动释放闭环。仓库/Preview 级统一队列也未证明存在。

### 8.3 证据链

- `src/workspace/runner-stream.mjs:1-150`：`branchOwnerStub` 以 repo+branch 定位 owner Durable Object；`registerRunnerClaim` 创建 owner 时将 `claimDeadline` 设为 `Number.MAX_SAFE_INTEGER`。
- `src/workflow/task-record.mjs:1-200`：TaskRecord 持久化任务执行状态、事件和 Alarm；其 Alarm 需要与分支 owner 租约机制明确区分。
- `src/workflow/task-events.mjs:1-192`：Claim 窗口和事件序号能力；Claim token TTL 不等于 branch owner lock TTL。
- 当前没有发现仓库/Preview 维度完整排队机制的证据。

### 8.4 绕过能力分析

- 持有者失联后，`Number.MAX_SAFE_INTEGER` 不会按正常短租约过期，可能永久占用分支。
- 锁 owner 和任务心跳不是同一概念；TaskRecord 心跳不能自动证明 branch lock 正常续租。
- 当前并发拒绝不等于排队；用户并行任务可能被拒绝而不是有序等待。
- Preview、仓库级互斥未得到证据。

### 8.5 缺口与最小补充

- 在现有 Durable Object 锁实现中使用资源键（repo/branch/preview）、owner task_id、lease_id、expires_at、heartbeat_at。
- 获取锁必须原子比较并设置租约；定期续租；过期后核验 owner 状态并自动释放。
- 对冲突请求排队，任务取消/失败/持有者失联时释放并唤醒队首。
- 防止旧 owner 在锁过期后继续写入：每次副作用校验 fencing token/lease generation。
- 不引入 Redis 或新框架，不创建第二套锁。

### 8.6 自动化检查与验收方法

- 同一资源并发提交两个任务，断言仅一个持有有效 lease，另一个进入队列。
- 心跳停止、持有者崩溃、DO 重启、租约过期后自动释放。
- 旧 lease owner 恢复后尝试写入必须被 fencing token 拒绝。
- 验证队列公平推进，无永久锁和重复释放。

### 8.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** PR #117
- **状态更新记录：**
  - 2026-12-27，PR #117（基线 `4b9aec8266c593dc475b103ad34c600e074441c8`）：原近似永久的 branch owner `claimDeadline=Number.MAX_SAFE_INTEGER` 已由有界 TTL 租约替代；TaskRecord 提供 acquire/heartbeat/release，TTL 限定 10–120 秒，DO Alarm 到期回收；Runner 事件流在有效 token 验证后续租，空闲时每 15 秒发送心跳，正常关闭释放租约；无法取得分支租约时写操作 fail-closed。代码：`src/workflow/task-record.mjs`、`src/workspace/runner-stream.mjs`、`src/workspace/executor.mjs`、`.github/workflows/workspace-runner.yml`。当前仍未实现排队与 fencing token，因此本项维持 PARTIAL/OPEN；租约与过期接管测试已补充。代码 Head `dceea534cc246ce83f108f2ea74eef9fa0fa0d10` 的 CI Run [52041660026](https://github.com/tianxin1300/openmanus-v2/actions/runs/52041660026) 已完成：L1 429/429 PASS、MCP 94/94 PASS、source line gate PASS、secret scan PASS、UI screenshots PASS；独立 workflow validate Run [52041660103](https://github.com/tianxin1300/openmanus-v2/actions/runs/52041660103) PASS。Production credential preflight、production smoke、deploy、rollback 为 SKIPPED，不计 PASS。紧随本记录的文档状态提交会产生新 PR Head，因此必须在新 Head 重跑必要 CI；不得移用上述旧 SHA 结果。

---

## 9. 超时熔断

### 9.1 约束原文（逐字保留）

> 9. 超时熔断
> - 模型调用、工具调用、任务整体分层定超时值，写进配置不写提示词；
> - 超时即停，算失败，回滚，禁止无限重试；
> - 审计 60 秒切换、任务超时是不是硬约束，还是只是提示词。

### 9.2 当前判定

**部分。** 模型步骤、工具命令、Runner Job 和任务整体均有超时配置/限制；但值分散，不能证明所有模型/工具入口都使用统一配置，也不能证明全局截止时间到期后所有副作用路径都会被取消。

### 9.3 证据链

- `src/orchestrator/step-heartbeat.mjs:1-101`：默认 interval 15 秒、timeout 60 秒；超时通过 AbortController 和 Promise.race 终止步骤。
- `src/orchestrator/stale-tasks.mjs:1-116`：15 分钟无心跳判 stale，60 分钟总运行上限；回收后已有文件改动仍保留。
- `src/workspace/command-policy.mjs:1-180`：工作区命令校验；命令超时还由 Runner 输入控制。
- ` .github/workflows/workspace-runner.yml:1-200`：timeout_sec 限定 10–300 秒，Runner Job timeout-minutes 为 10。
- `src/orchestrator/tool-loop.mjs:1-180`：聊天工具循环和取消竞争路径；需保证所有工具调用都绑定相同截止时间。
- `src/orchestrator/step-heartbeat.mjs` 的模型 failover 逻辑是步骤级路径，不能推导所有聊天调用都统一按 60 秒切换。

### 9.4 绕过能力分析

- 模型调用存在独立 30 秒或 60 秒调用路径；不同入口可能采用不同 timeout。
- 步骤无进展超时与任务总运行上限不同；前者可被进度更新重置，后者需可靠调度检查。
- stale task 终态化后，工作区已有文件改动保留，不等于回滚。
- Promise 超时若底层工具未正确接收 AbortSignal，底层副作用可能继续运行。
- 超时后的模型切换次数和重试策略需由服务端统一限制。

### 9.5 缺口与最小补充

- 在统一执行配置中定义 model_timeout、tool_timeout、task_deadline、heartbeat_interval、max_provider_switches、max_retries。
- 所有模型和工具调用共享任务截止时间，并向底层执行器传递 AbortSignal/取消 token。
- Durable Object Alarm 在任务截止时写入终态并阻断后续写入。
- 超时后停止新副作用；代码回滚/数据向前修复按第 6 项处理。
- 不在提示词中维护超时策略，不引入第二套任务计时器。

### 9.6 自动化检查与验收方法

- 注入模型永不返回、工具永不返回、Runner 超时、心跳丢失和任务总超时。
- 到期后断言工具不再启动、旧回调不能写入、状态只终结一次。
- 统计模型切换和重试次数，超过配置立即熔断。
- 证明材料：配置文件、Alarm 事件、任务终态、取消后的无副作用测试。

### 9.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 10. 证据留存

### 10.1 约束原文（逐字保留）

> 10. 证据留存
> - 每次交付必须附测试日志、真实资源查询结果、回滚记录；
> - 缺证据就不算完成；
> - 审计现有 Actions 日志里，这 3 样是不是都有。

### 10.2 当前判定

**部分。** Actions 运行有测试日志、真实资源 Smoke 查询和部署前版本读取；但没有证据证明每次交付都有统一证据包和明确回滚状态。未触发回滚的 SKIPPED 不能冒充回滚成功。

### 10.3 证据链

- Run [52032526784](https://github.com/tianxin1300/openmanus-v2/actions/runs/52032526784)：L1/MCP/Secret Scan 测试日志；生产 Access 与任务索引真实查询；部署版本与流量核验。
- Run 52032526784 的 MCP 日志：94/94 PASS，0 skipped。
- Run 52032526784 的 rollback Job：SKIPPED，因为 Smoke 成功；没有实际回滚记录。
- Run [52032988990](https://github.com/tianxin1300/openmanus-v2/actions/runs/52032988990)：Relay 失败日志，错误 `relay_workspace_branch_scope_denied`。
- `.github/workflows/ci.yml`：部署、Smoke、回滚 Job 实现；该工作流不是每个普通交付都自动生成完整交付证据包。
- `docs/RELEASE-AND-ROLLBACK-POLICY.md:1-61`：要求生产检查输出时间、主机、请求/测试标识及 PASS/FAIL/NOT_RUN。

### 10.4 绕过能力分析

- Actions 日志存在不等于每个任务交付都引用了日志。
- 真实资源查询只覆盖当前 Smoke 检查范围。
- 回滚 Job SKIPPED 代表未执行，不代表回滚成功。
- 旧 SHA 的测试或资源结果不能证明新 Head 的交付状态。
- 没有统一 Manifest 时，模型可在正文中遗漏失败日志或将 NOT_RUN 描述为成功。

### 10.5 缺口与最小补充

- 为每次交付生成机器可读 Evidence Manifest：Head SHA、PR、Run ID、测试结果、日志 URL/Artifact、资源查询结果、部署版本、回滚状态和恢复结果。
- 回滚状态采用明确枚举：`NOT_TRIGGERED`、`SUCCEEDED`、`FAILED`、`NOT_RUN`；不得用 SKIPPED 表示 PASS。
- 服务端交付门禁验证 Manifest 引用与目标 SHA 一致。
- 复用现有 Actions Artifact 和事件存储，不创建新的审计数据库。

### 10.6 自动化检查与验收方法

- 缺任一必需证据字段则交付失败。
- 测试 Run SHA 与交付 Head 不一致时失败。
- 资源查询 HTTP 错误、无结果或过期时失败。
- 回滚未触发时必须显示 NOT_TRIGGERED；失败时显示 FAILED 并阻断成功声明。
- 证明材料：Evidence Manifest、Artifact、Run 日志、资源查询记录。

### 10.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 11. 生产复现验收

### 11.1 约束原文（逐字保留）

> 11. 生产复现验收
> - 完成标准是按用户真实操作路径在生产环境复现通过；
> - CI 绿、模拟测试过不算完成；
> - 修复前必须先有能复现故障的测试或生产证据；
> - 无法生产复现的，明确标 NOT_RUN，不得报完成。

### 11.2 当前判定

**未实现。** 生产部署有 Access 和只读任务索引 Smoke，但当前 Run 的任务索引返回 0 条任务，没有真实用户任务从聊天到执行、验证、PR 和 awaiting_approval 的生产复现证据。

### 11.3 证据链

- `.github/workflows/ci.yml`：生产部署 Smoke 包括 Access 和任务索引检查。
- `docs/RELEASE-AND-ROLLBACK-POLICY.md:1-61`：生产 Smoke 检查范围。
- Run 52032526784：Access 匿名 HTTP 302、认证 HTTP 200、任务索引 HTTP 200，但 tasks_length=0。
- Run 52032526784 的部署成功不能替代真实任务链路。
- Run 52032988990：Relay 执行失败，进一步说明生产路径相关执行工具仍有阻断问题。

### 11.4 绕过能力分析

- CI 绿只证明 CI 检查通过。
- 部署 Smoke 证明生产接口基本可达，不证明用户操作能完成实际任务。
- 模拟 fixture 或 mock 不构成生产复现。
- 无法生产执行时若没有 NOT_RUN 机器状态，模型可能把未执行描述为完成。

### 11.5 缺口与最小补充

- 建立受控生产 E2E 验收路径，使用隔离测试仓库/分支和明确测试标识，模拟真实用户从聊天发起任务。
- 验证真实 TaskRecord、Runner Run、分支 SHA、CI、PR、awaiting_approval 状态。
- 若受权限、资源或安全限制不能执行，机器记录 NOT_RUN，并阻断“生产复现通过”声明。
- 修复前先保存可复现的失败测试或生产证据；修复后在同一真实路径复测。
- 不以 Preview、模拟任务或 CI 绿替代生产验收。

### 11.6 自动化检查与验收方法

- 从生产入口发送真实任务，记录 task_id、request_id、Runner Run ID、分支和 SHA。
- 验证任务确实执行、测试、创建 PR，并停在 AWAITING_APPROVAL；不得自动合并或部署。
- 生产资源不可用时断言状态为 NOT_RUN/BLOCKED。
- 证明材料：生产 E2E Run、真实资源查询、TaskRecord/PR 状态和用户操作步骤。

### 11.7 状态栏

- **当前判定：** 未实现
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 12. 幂等

### 12.1 约束原文（逐字保留）

> 12. 幂等
> - 重复提交、重复回传、重试不得产生新对话、新任务、新记录；
> - 同一请求重复到达返回已有结果，不报冲突、不新建；
> - 审计对话创建、任务派发、Claim 回传三条链。

### 12.2 当前判定

**部分。** 对话 turn 去重、Claim Batch 重复序号和部分 Relay request_id 查重已实现，但没有统一稳定的客户端请求幂等键贯穿对话创建、任务派发和 Claim 回传。重复 Claim 的部分不匹配场景仍会 409，Relay 查重也不是原子预留。

### 12.3 证据链

- `src/orchestrator/chat-turn.mjs:1-152`：`ensureConversation` 按 conversation ID 和 turnId 查重；缺失 conversation ID 时的创建身份需要独立验证。
- `src/workflow/task-events.mjs:1-192`：Claim Batch 序号和事件存储；局部重复序号逻辑不等于端到端幂等。
- `src/workspace/runner-stream.mjs:1-150`：Claim ID、tenant key、toolCallId、Run ID 绑定与分支 owner 锁。
- `src/workflow/task-record.mjs:1-200`：任务记录、Claim 和 Alarm 的持久化路径。
- `.github/workflows/workspace-runner.yml:1-200`：request_id 输入格式校验。
- `.github/workflows/controlled-workflow-dispatch-relay.yml:130-222`：Relay 对 request_id 等字段进行格式和签名校验；格式校验不等于返回原结果的幂等。
- Run 52032988990：Relay 当前执行失败；此 Run 本身不证明幂等正确。

### 12.4 绕过能力分析

- 如果客户端没有稳定 conversation ID，重复创建请求可能产生新对话 ID。
- 任务启动使用新 task ID，若重试请求未携带稳定幂等键，则可能产生新任务。
- 随机生成的 idempotencyKey 不能识别同一逻辑请求的重试。
- 重复 Claim 在 Run ID/Token 不匹配等情况下仍可能返回冲突，而不是已有结果。
- Relay 查重与派发之间若无原子记录，两个并发重复请求仍可能同时通过查重并派发。

### 12.5 缺口与最小补充

- 由请求入口生成或要求稳定 request_id，并按 tenant/user + repo + request_id + canonical payload hash 建立唯一幂等记录。
- 对话创建、任务派发、Runner 派发和 Claim 回传复用同一请求身份/关联键。
- 第一次请求原子预留并记录状态；并发重复请求等待或返回已有状态/结果。
- 同一 request_id 携带不同 payload 必须拒绝，防止键冲突被滥用。
- 保留现有 TaskRecord/DO 存储，不另建任务表或第二条执行链。

### 12.6 自动化检查与验收方法

- 并发提交相同聊天请求 2 次、10 次，最终只存在一个 conversation、一个 user turn 和一个 task。
- 模拟派发响应丢失后重试，Runner 只启动一个 Run，重复请求返回已有结果。
- 重复 Claim、重复批次、重复输出回传不增加事件或副作用。
- 同 request_id 不同 payload 必须拒绝。
- 证明材料：幂等记录、TaskRecord、Run ID、事件序号和负向测试。

### 12.7 状态栏

- **当前判定：** 部分
- **跟踪状态：** OPEN
- **负责人/PR：** 未分配
- **状态更新记录：** 尚无修复记录。

---

## 13. 六层实施边界（审计建议，非已批准实施）

以下六层用于把缺口归属到现有组件，避免另建第二套执行链。它们是待解决清单，不代表已授权修改核心架构。

### A. 执行约束层

- 覆盖：第 1、2、4 项。
- 组件：`src/contracts/v1`、`src/orchestrator/plan.mjs`、`src/orchestrator/evidence-gate.mjs`、`src/workflow/task-record.mjs`。
- 最小工作：冻结 task scope/goal hash；增加交付 Schema；终态转换强制验证。
- 边界：不新增独立开发台、Code API、任务存储、状态机或第二条执行链；服务端验证/PR/审批节点仍由服务端独占写入。

### B. 资源执行层

- 覆盖：第 3 项。
- 组件：`src/policy`、`src/tools/mcp-catalog.mjs`、`integrations/my-github-mcp`、`src/workspace/command-policy.mjs`、Relay/Runner workflows。
- 最小工作：未知工具 fail-closed；统一仓库/分支/路径权限；验证执行环境网络边界；修复 Relay/Runner 契约。
- 边界：保留 GitHub + Cloudflare 现有连接，不重建 Token/Connector；不把提示词作为权限层。

### C. 可靠性层

- 覆盖：第 6、8、9 项。
- 组件：现有 TaskRecord Durable Object、Alarm Scheduler、Runner owner DO、workspace executor。
- 最小工作：代码/数据恢复分类；TTL + heartbeat + fencing lease；统一超时配置和取消截止。
- 边界：复用 Durable Objects；不引入 Redis、新框架或第二套锁/任务计时器。

### D. 身份与请求层

- 覆盖：第 7、12 项。
- 组件：请求入口、`chat-turn.mjs`、`task-store.mjs`、Runner claim、Relay、Secret redaction。
- 最小工作：输入到上下文前的 Secret 检查；统一稳定 request_id 和原子幂等记录。
- 边界：Token/Secret 只存在 Secrets；不输出明文；不池化用户 Key，不使用 Cookie/会话抓取。

### E. 验收层

- 覆盖：第 10、11 项，并支撑第 4 项。
- 组件：`.github/workflows/ci.yml`、生产 Smoke、Evidence Manifest、测试脚本和 Artifact。
- 最小工作：统一证据清单；真实生产用户路径验收；NOT_RUN/ SKIPPED 不能算 PASS。
- 边界：CI 绿不等于生产验收；部署和回滚必须保留明确授权边界。

### F. 仓库记忆层

- 覆盖：第 5 项。
- 组件：`docs/PROJECT_MEMORY.md`、本文件、架构/发布政策、任务启动流程。
- 最小工作：任务接手前读取权威文件并记录 SHA；冲突时以当前版本化仓库状态为准；本文件只追加审计修复证据。
- 边界：不以模型记忆覆盖仓库；不删除历史判定和证据；不把未验证状态写成完成。

---

## 14. 总体验收标准

任何一项只有同时满足以下条件，才可把跟踪状态从 OPEN 更新为 VERIFIED：

1. 有实际代码/Actions/MCP/模板/脚本实现，而不只是提示词或文档承诺。
2. 有正向与负向自动化测试，负向测试证明违规请求被服务端/执行环境阻断。
3. 测试运行对应当前待验收 Head SHA；旧 SHA 测试不得移用。
4. 有真实资源状态或明确的 NOT_RUN；SKIPPED、BLOCKED、NOT_RUN 均不计 PASS。
5. 对涉及生产路径的约束，必须有真实生产用户路径证据；CI 和 mock 不替代。
6. 有可复核的测试日志、Run ID、资源引用、文件路径/行号和失败证据。
7. 若有回滚，记录目标 SHA/Version、失败原因、影响范围和恢复后验证；未触发回滚明确标记 NOT_TRIGGERED。
8. 修复一项只更新该项状态和追加证据；不得因一项测试通过而连带改判其他项。
9. 判定变化必须保留旧判定、追加新证据和变更原因，不得覆盖历史记录。
10. 合并 main、生产部署、Secret 变更、破坏性操作和核心架构变更分别需要用户明确授权。

## 15. 证据更新格式（后续只追加）

每次修复完成后，在对应项目的「状态更新记录」追加以下结构：

```markdown
#### YYYY-MM-DD — 修复证据更新
- 原判定：
- 新判定：
- 跟踪状态：OPEN / IN_PROGRESS / VERIFIED / BLOCKED
- 基准 Head：
- PR：
- 文件与行号：
- 自动化测试：
- Actions Run ID/URL：
- 真实资源验证：
- 回滚状态：
- 失败/未运行项：
- 判定变更理由：
```

**状态定义：**
- `OPEN`：尚未修复或缺少完整证据。
- `IN_PROGRESS`：已有实现，但测试或真实资源验收未完成。
- `VERIFIED`：当前 Head 上实现、负向测试、真实资源证据和必要生产路径均通过。
- `BLOCKED`：受权限、资源、审批或外部条件阻断；不得报告完成。

**正文维护规则：** 第 1–14 节为本次审计原始记录，后续只追加更正/证据，不得删除、缩写或改写原文。当前状态栏可更新，但必须在状态更新记录中保留旧值、新值及证据链。

## 17. 第 13 项：执行链完整性（追加，不改写前文）

### 13. 约束原文（用户原文照录）

- 对话、任务、执行共用同一 ID 链和状态源，
  禁止平行状态副本；
- 每段交接必须可追溯：消息→任务→派发→回传→交付，
  任一环节断链即失败，不静默新建；
- 前端显示状态必须能由服务端事件流重放得到。

### 当前判定

**部分实现（PARTIAL）；跟踪状态：OPEN。** 本判定只针对本节列出的代码和测试证据，不把既有架构目标或模型承诺当成已实现。现有实现已具备 task 维度的持久化记录、执行上下文关联字段、任务事件日志及 SSE 断点回放；但尚无充分证据证明从聊天消息入口到最终交付的所有交接均强制沿用同一 ID 链、断链必定 fail-closed，也未证明前端全部状态展示可仅由服务端事件流完整重建。

### 证据链（当前审计基准）

- 审计分支 Head：`fe2c12817f0e5ff5ca993e5939e94cc78ab0afc4`；PR #118，基底 `acd6a90853aef2683ce3d0cc81941397718130a1`。本节追加提交后必须以新 Head 重跑检查，旧 Head 的 CI 不得移用。
- ID 隔离和权威 task 存储：`src/workflow/task-store.mjs:3-16` 以 userId、repo、taskId 组合 Durable Object key；`src/workflow/task-store.mjs:119-120` 通过该 key 创建记录；`src/workflow/task-store.mjs:189-202` 按同一 task key 读取版本并更新。
- 任务记录携带关联标识：`src/workflow/task-store.mjs:48-52` 摘要 parentTaskId、upgradedFromThreadId、correlationId；`src/contracts/v1/execution-context.mjs:47-56,64-97,131-149,179-206` 定义 correlationId、taskId、parentTaskId 和执行信封；`src/workflow/task-record.mjs:103-104,209-216` 返回/生成关联字段。
- 事件源及回放：`src/workflow/task-events.mjs:5,55-83,125` 定义允许的事件类型、单调 seq、持久化、游标读取和 SSE 帧；`src/workflow/task-record.mjs:25-30,51-65,80-82` 追加事件并按游标回放/推送；`src/orchestrator/task-stream.mjs:4-9` 从 Last-Event-ID 或 after 游标恢复。
- 前端订阅：`frontend/js/task-stream.mjs:1-21,27-35` 按 taskId 维护 EventSource、过滤重复 seq 并交付事件回调；`frontend/js/app.mjs:342,366-399` 使用 taskId/threadId/rootThreadId/parentTaskId 并在任务响应后跟踪任务。
- 现有自动化证据：`tests/l1/task-event-stream.test.mjs:72-82,90-106` 覆盖事件顺序、游标读取、SSE Last-Event-ID 回放和终态结束；`tests/l1/task-isolation.test.mjs:10-29` 覆盖 task 存储隔离；`tests/l1/conversation-continuity.test.mjs:90-171,302-345` 覆盖 conversationId、threadId、taskId、rootThreadId 和 parentTaskId 的连续性场景。
- 本次追加前可见的 Actions Run `52036807244`（Head `fe2c12817f0e5ff5ca993e5939e94cc78ab0afc4`）：L1 Guardrails SUCCESS；UI Screenshots 当时 IN_PROGRESS；Credential Preflight、Production Smoke、Rollback 为 SKIPPED。该 Run 不是本节追加提交的验证证据，且 SKIPPED 不计 PASS。

### 缺口与绕过能力分析

1. **ID 链尚未证明全链强制。** 现有代码可见 taskId、conversationThreadId、rootThreadId、parentTaskId、correlationId 等关联字段；它们在不同阶段可能具有不同语义。当前证据没有证明每个 message、router 决策、task 创建、runner dispatch、claim 回传、最终交付都必须携带并校验同一组关联标识。若某条入口允许缺少关联 ID 后创建新的 chat/task，可能形成平行链。
2. **事件流与状态快照并存。** TaskRecord 持久化事件并支持 SSE 回放，但任务读取接口仍返回 task 快照；前端 `app.mjs` 在收到事件时还会重新读取 task API 并 paint。现有证据证明“事件可回放”和“前端订阅事件”，不等于证明“前端全部可见状态仅由事件流重放产生”。必须验证快照与事件序列的一致性、重连/事件缺口/保留期截断的处理。
3. **断链 fail-closed 未被端到端证明。** 现有连续性测试覆盖若干 follow-up 路径，但尚未看到针对 message→task、task→dispatch、dispatch→claim、claim→result、result→delivery 每个边界的缺 ID、错 ID、跨 task ID、重复交接和中途丢失的完整负向矩阵。不能仅凭存在 correlationId 或测试名称判定阻断了静默新建。
4. **前端本地状态不等于权威状态。** 本地 conversation cache 可用于刷新后显示内容，但必须与服务端权威 task 状态区分；缓存恢复不得在服务端链不存在时伪装成已同步的 task/执行状态。
5. **事件保留与序列缺口。** 事件日志有保留上限；读取返回 truncated 标志。前端当前订阅代码检查 seq 单调和重复，但此处未证明检测 seq 跳号后必定重新同步或明确报错，不能把断点续传等同无损重放。

### 最小补充（只补本约束，不扩展架构）

- 在现有 execution envelope / task record / event schema 中明确并贯穿 `conversation_id`（或现有 thread/root 标识）、`task_id`、`correlation_id`、`parent_task_id`、`tool_call_id` / dispatch claim 标识的映射规则；复用现有字段，不新建第二套 ID 系统。
- 在每个现有交接边界增加服务端校验：上游 ID 必须存在且与目标 task/claim/result 一致；缺失、错配或无法读取上游记录时返回明确错误并写审计事件，禁止 fallback 创建新 conversation/task。
- 将服务端事件流定义为前端运行状态的权威重放源。快照只作为初始化/加速，并必须以事件游标核对；seq 跳号、truncated 或事件存储不可用时暂停显示为实时成功状态，触发受控全量同步或显示明确不可验证状态。
- 复用现有测试和事件系统，补充端到端正向链路、每段断链/错 ID/重复回传的负向测试，以及前端从空白状态重放事件后得到与服务端最终状态相同的断言。不得引入新框架或平行状态存储。

### 验收方法

- 正向：从真实聊天消息创建对话，派生任务，派发 workspace/runner，接收 claim 与结果，形成交付；断言各事件和记录的 conversation/thread、task、correlation、parent、dispatch/claim 标识可关联追溯，且没有额外 task/conversation。
- 负向：逐段删除 ID、替换为其他 task 的 ID、伪造 parent/correlation、丢失 claim/result、重复派发或回传；每种情况均应 fail-closed，返回明确错误，写入可审计失败事件，不创建新 task、不产生孤儿交付。
- 重放：清空前端内存状态，仅从服务端事件流按游标重放，断开并重连、重复事件、seq 跳号、事件保留截断、事件服务失败均需覆盖；可重放时最终 UI 状态必须与服务端 task 权威状态一致，不可重放时 UI 必须明确显示未验证/同步失败。
- 当前 Head 上运行 L1、MCP、UI 测试及新增的链路一致性检查；保存完整 Actions Run URL/ID、日志和测试名称。涉及真实生产用户路径时另行执行获授权的生产验收；CI/mock 不替代生产验收。未执行项标记 NOT_RUN，不得报 PASS。

### 状态栏

- 当前判定：**部分实现（PARTIAL）**
- 跟踪状态：**OPEN**
- 实现状态：已有 task 维度持久化、execution envelope 关联字段、事件日志和 SSE 回放；全链一致性与前端纯事件重放尚未证明。
- 证据状态：代码与 L1 测试证据已定位；本次追加提交的新 Head CI：**待运行**。
- 生产复现：**NOT_RUN**（本次仅追加审计文档，没有进行生产路径操作）。
- 状态变更规则：只有当前 Head 上新增的正/负向自动化证据、事件重放一致性证据及必要的生产证据全部满足验收方法，方可将 OPEN 更新为 VERIFIED；更新必须另行追加证据，不得覆盖本节历史内容。

---

## 16. 本次文档 PR 的 CI 治理证据（追加记录）

- PR：[#118](https://github.com/tianxin1300/openmanus-v2/pull/118)
- 初始 Head：`60269f1fd75b4017f65d324750f48a2d7b46a9b7`
- Actions Run：`52036692907`，Run URL：https://github.com/tianxin1300/openmanus-v2/actions/runs/52036692907
- 第一次 L1 Guardrails 失败原因：`scripts/check-ci-gates.mjs` 拒绝 PR 描述缺少 `<!-- APPROVED_FILES_START --> ... <!-- APPROVED_FILES_END -->` 区块；YAML 校验本身通过。日志 job：`160895701842`。
- 随后已将 PR 描述补充为只声明 `docs/WORKFLOW_CONSTRAINTS.md` 的 APPROVED_FILES 区块。对原 Run 执行 rerun 仍使用首次 workflow_dispatch/pull_request 事件载荷，第二次日志仍显示旧 PR_BODY，因此不能把该次 rerun 当作修复后验证。
- 下一次同步事件必须读取更新后的 PR 描述并重新执行治理门禁；在新的 Head/Run 上 L1 Guardrails 成功前，CI 状态保持 OPEN/未通过。
- 该失败属于 PR 描述治理门禁，不是审计文档本身的 Markdown/YAML 解析失败；仍然是必须修复并以新 Run 证明的真实失败。