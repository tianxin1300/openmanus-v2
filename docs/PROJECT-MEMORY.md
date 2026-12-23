# PROJECT-MEMORY — OpenManus V2

本文件是 V2 项目的长期协作与交付记忆。架构规范以 [ARCHITECTURE.md](./ARCHITECTURE.md) 为准；发生冲突时，以用户最新明确指令为准。

## 项目身份与范围
- 仓库：`tianxin1300/openmanus-v2`。旧仓库 `openmanus-gateway` 已冻结，只作历史取证，不开发、不搬运、不引用其实现作为 V2 基础。
- BYOA：用户连接自己有权使用的 AI 账户/API Key/本地 Runtime，由唯一 Total Agent 统筹规划、分工、交接、互审、验证、交付。
- 不转售 Token、不池化用户 Key；网页订阅不等于 API 权限；禁止 Cookie、浏览器会话和登录态抓取。
- ACP、Agent Network、Marketplace、Agent Store 本版不做，排到 P7 再议。

## 唯一交付 PR（最高优先级）
- **PR #1 是 V2 第一版唯一交付 PR**：[feat(v2): first unified chat-to-code vertical slice](https://github.com/tianxin1300/openmanus-v2/pull/1)。
- **唯一工作分支：** `code/v2-p0-foundation`。本项目本轮和后续所有修改只能进入这个 PR 分支；禁止另开 PR、禁止复制第二套实现。
- **Head 跟踪规则：** 每次开始工作必须先读取本文件，再从 GitHub 实时读取 PR #1 的 head branch 和 head SHA；不可依赖本文件中的旧 SHA。当前 PR API 实时 Head：`19557c5c005486ad67ef4c71a21a2ffe9f3cddff`；该 Head 的 PR Run #72 和 Push Run #71 均 success。后续仍以 PR API 实时值为准。
- PR 保持 OPEN / awaiting user approval；不得合并 main，不得部署。
- 探针分支 `work/v2-first-delivery-20261223` 的唯一提交 `f05b91a0f8bd7a72259811089a5ab518b817d8b6` 只在初始 README 追加四行临时探针标记，没有产品代码或独立文档成果。PR #1 的 README 已整体替换旧模板，因此探针标记不是应保留的项目内容。删除能力缺陷已通过连接器仓库 PR [openmanus-gateway#2470](https://github.com/tianxin1300/openmanus-gateway/pull/2470) 修复代码；该 PR 尚未合并、部署，待获批部署后删除探针分支并回读 404。

## 唯一执行链与安全约束
- 聊天是唯一用户工作入口；聊天、执行、审批共用同一 UEAP 执行信封、Policy、Audit、任务状态机和 Durable Object 任务记录。
- 主链目标：认证身份 → task_id → 绑定项目/仓库与执行信封 → Default Deny Policy → Audit → 临时分支 → 精确文件补丁 → 验证 → PR → `AWAITING_APPROVAL`。
- `POST /api/tasks` 只能是同一 orchestrator 的 API 别名，不得形成第二执行器。
- 任务按 authenticated user + repo + task_id 隔离；禁止单槽覆盖。
- 服务端独占验证、PR、审批节点状态写入权。模型只能生成和调整普通计划节点。
- 合并和生产部署分别需要用户明确授权。

## 前端要求
- 输入框上方展示模型动态生成的计划节点；节点数量与标题随任务变化，不得写死步骤或伪造百分比。
- 验证、PR、审批节点由服务端注入。
- 任务运行中输入框保持可用，允许纠偏；提供取消。
- 同一任务显示 Diff、验证证据、PR 和审批状态；刷新后从服务端恢复 task。
- 真浏览器截图必须覆盖手机和桌面；空白欢迎页截图不能证明任务进度、Diff 或审批交互。

## 已落仓项目文件
- 四份文档：`README.md`、`AGENTS.md`、`docs/ARCHITECTURE.md`、`docs/PROJECT-MEMORY.md`。
- Worker/身份/契约：`src/index.mjs`、`src/identity/`、`src/contracts/v1/`、`src/shared/`。
- 唯一后端链：`src/policy/`、`src/audit/`、`src/workflow/`、`src/orchestrator/`、`src/tools/`、`src/providers/`。
- 前端：`frontend/index.html`、`frontend/js/api.mjs`、`frontend/js/app.mjs`、`frontend/js/progress.mjs`、`frontend/js/diff.mjs`、`frontend/styles/app.css`。
- CI 与测试：唯一 workflow `.github/workflows/ci.yml`；`tests/l1/`；`scripts/check-line-budget.mjs`；`scripts/secret-scan.mjs`。

## 当前实况：已完成与未完成
### 已完成（仓库文件/当前已观察证据）
- PR #1 的 53 个变更文件已通过 GitHub 文件列表回读；上述四份文档均在 PR 文件清单。
- Worker、聊天入口、任务 API、执行信封、Default Deny Policy、Audit、状态机、Durable Object 任务存储、GitHub 分支/Blob/Git Data 补丁/CI/PR 调用路径均已落仓。
- 前端包含聊天输入、模型计划进度渲染、服务端状态节点展示、运行时纠偏消息、取消、Diff、审批控件和 task URL 恢复代码。
- 唯一 CI workflow 有两个 Job：L1/500行/secret scan，以及浏览器截图；当前 PR Head `19557c5c005486ad67ef4c71a21a2ffe9f3cddff` 对应 PR Run [51276490903](https://github.com/tianxin1300/openmanus-v2/actions/runs/51276490903) success；同 Head Push Run [51276483301](https://github.com/tianxin1300/openmanus-v2/actions/runs/51276483301) 也 success。
- 当前 Head 的截图 Artifact [17638062578](https://github.com/tianxin1300/openmanus-v2/actions/runs/51276490903/artifacts/17638062578) 已下载并人工打开检查：`mobile.png` (390×844，用户指令、AWAITING_APPROVAL、5/6 动态进度、审批/Diff 控件)；`desktop.png` (1440×1000，Diff 对话框及底层任务态)。

### 未完成 / 不得报 PASS
- 尚无真实 Cloudflare Access 登录环境下，从聊天触发任务并真实执行 GitHub 写入、等待 CI、创建 PR、停在 `AWAITING_APPROVAL` 的端到端运行证据。CI 的 L1 成功不等于真实外部闭环通过。
- 任务态 UI 夹具截图已完成：`frontend/js/app.mjs` 提供仅用于显式 `?fixture=` 参数的静态 UI fixture，CI 已改为截取 `awaiting-approval` 手机视图与 `diff` 桌面视图；该夹具不调用后端、不执行写操作。Run #68 的 Artifact 已人工检查，确认手机端展示用户消息、5/6 步、等待用户审批和 Diff/批准控件；桌面端展示 Diff 对话框。夹具仅证明 UI 渲染，不代表真实后端运行。
- 尚无真实 Cloudflare Access 登录环境下的运行态浏览器截图；也尚无真实任务端到端集成运行证据。夹具截图不能替代真实后端执行验收。
- 探针分支删除尚未完成。连接器工具修复唯一 PR 为 [openmanus-gateway#2470](https://github.com/tianxin1300/openmanus-gateway/pull/2470)，当前 Head `72a35e5be6076bf6fa6950adc589282ceb10be37`，Run [51276778397](https://github.com/tianxin1300/openmanus-gateway/actions/runs/51276778397) success；尚未合并、部署，线上工具仍未刷新。重复 PR #2473 已关闭，重复分支已删除；审计报告已回收到 PR #2470。部署获批后的首项操作是删除 `work/v2-first-delivery-20261223` 并回读 404。在此之前不得声称已删除。
- 审批只记录用户意图；PR 合并、生产部署、Secret 变更仍未授权。

## 每次推进的强制开场
1. 先读本文件。
2. 读取 PR #1，核实当前 head branch、Head SHA、状态。
3. 核对 PR 文件清单与最新 Head 的 CI Run，不使用旧 SHA 证据。
4. 只在 `code/v2-p0-foundation` 修改；不新建 PR/分支，不复制实现。
5. 修改后重跑当前 Head 的 CI，更新本文件与 PR 描述；报告已实现、已提交、已验证、未完成。
