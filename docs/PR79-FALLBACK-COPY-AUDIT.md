# PR #79：固定兜底文案扫描与处理账本

扫描基线：PR #79 分支 `code/runtime-intent-longdoc-unification`，初始 Head `e4f5afddd1d763c05660d3ee0aacab4904a6c3ac`。
本账本只把“没有业务数据时仍输出固定、泛化的任务回执”视为待清理项；确定性安全拒绝、错误解释、进度标签和空状态提示不属于同一类。

## 1. 已删除的固定回执

| 文件 | 原固定回执 | 处理 | 新行为 |
|---|---|---|---|
| `frontend/js/app.mjs` | `任务消息已处理。` | 删除 | 只展示服务端返回的动态 `result.reply`；为空时不伪造任务已处理的回执。 |
| `frontend/js/app.mjs` | `任务状态已更新。` | 删除 | 只展示服务端根据本轮结果生成的动态回复。 |
| `frontend/js/task-actions.mjs` | `任务状态已更新，请查看当前步骤和文件改动。` | 删除 | 取消后使用 `buildStatusSummaryText(latest)`，从真实状态、完成步骤、当前步骤、分支、文件路径和耗时生成摘要；无摘要时不追加虚构回执。 |

## 2. 保留项与理由

| 文件 / 区域 | 保留内容类型 | 保留理由 |
|---|---|---|
| `src/orchestrator/humanize-error.mjs` | 机器错误码对应的中文解释 | 每条文案由真实错误码选择，并可附带文件路径、CI Run URL 或动态错误详情；这是错误目录，不是“任务已处理”式回执。 |
| `src/orchestrator/entry.mjs` | 缺少仓库、权限拒绝、审计不可用、执行上下文不匹配等回复 | 这些是 Default Deny / fail-closed 的确定性拒绝与输入校验结果，必须明确说明未启动或未修改。 |
| `src/orchestrator/pending-action.mjs`、`src/orchestrator/command-confirmation.mjs` | 删除、覆盖、权限变更和生产命令的确认问题 | 这些文案明确目标仓库、分支和二次确认门槛，不能改成模糊的模型自由发挥。 |
| `src/orchestrator/deploy.mjs`、`src/orchestrator/async-ci.mjs` | 部署/回滚/CI 的状态消息 | 消息绑定真实流水线状态、Version、PR 编号或 Run URL；用于准确表达排队、失败、完成，不是通用兜底。 |
| `src/orchestrator/running-message.mjs` | `formatProgress` 生成的进度摘要 | 从真实步骤、完成数、当前步骤、等待项、耗时和长文进度动态计算。模型协作回复也携带当前进度，不以固定文案替代。 |
| `src/orchestrator/runner.mjs`、`src/tools/github.mjs` | 文件定位、分支、PR 和文件路径回复 | 包含实际解析出的目标路径、分支和 PR 信息，保留其上下文有助于定位执行结果。 |
| `src/orchestrator/longdoc.mjs` | 长文交付摘要 | 由真实目标文件、章节数和字数生成。 |
| `frontend/js/progress.mjs` | 状态徽标、步骤标签和部署状态标签 | 属于界面状态枚举，不是聊天回执；状态值由任务数据驱动。 |
| `frontend/js/i18n.mjs`、`home.mjs`、`tools-sheet.mjs`、`context-sheet.mjs`、`file-viewer.mjs`、`item-sheet.mjs` | 按钮、加载中、空列表、无 Diff、复制、保存等提示 | 属于界面操作标签或数据缺失状态；不是声称任务已执行的聊天回执。保留可避免把 UI 文案误删成空白。 |
| `frontend/js/app.mjs` | `请求失败：`、读取失败提示 | 后接实际异常内容并保留重试入口，属于错误展示，不是成功回执。 |
| `frontend/js/fixture.mjs` | 演示对话中的预置用户/助手消息 | 仅用于本地 UI fixture，不进入生产聊天处理链；保留以继续验证展示布局。 |
| `src/orchestrator/continuity.mjs`、`running-message.mjs` | 模型 system prompt | 这是模型行为约束，不是直接展示给用户的固定回执。 |

## 3. 扫描覆盖范围

已检查当前 PR 分支中实际生成或呈现聊天回复的生产运行时模块：
- `src/orchestrator/*.mjs`
- `src/tools/github.mjs`、`src/workspace/*.mjs`
- `src/workflow/*.mjs`、`src/audit/*.mjs`
- `src/contracts/v1/event-schema.mjs`、`task-state.mjs`、`manifest.mjs`
- `src/providers/index.mjs`、`keys.mjs`、`src/identity/access.mjs`、`src/policy/*.mjs`
- `frontend/js/*.mjs`
- `integrations/my-github-mcp/worker.js`

另检查相关 L1 测试与 fixture。部署脚本、供应商协议适配器和纯文档不负责生成任务聊天回执，不纳入回执候选项；UI 状态、空状态、错误目录、安全确认、模型提示和 fixture 预置消息均分类保留。

## 4. 回归约束

`tests/l1/runtime-fallback-copy.test.mjs` 验证：
1. 前端不再包含三条泛化固定任务回执。
2. 取消任务摘要必须由真实任务状态、步骤、分支和文件改动生成。
3. 服务端未提供回复时，前端不伪造“已处理/已更新”成功确认。

## 5. PR 范围与治理门禁

本账本、两个新增审计/编码辅助模块及两份新增 L1 测试均已登记在 PR #79 的 `APPROVED_FILES` 清单中；本轮只更新该 PR 原分支，不创建第二条交付 PR，不触碰 `main`、生产部署或 Secret。

## 6. 2026-12-25 全量源码扫描与截图复核

扫描 Head：`be001000d31e0c13d015d4c4130d6fbeec141ae1`。

- 对 `src/`、`frontend/`、`integrations/`、`scripts/` 下 97 个受跟踪的 JS/MJS/HTML/CSS 文件逐文件扫描七条禁用回执句式。
- 生产聊天、任务、工作区和前端运行时代码：禁用句式命中 0。
- `scripts/compare-ui-baseline.mjs` 中保留三条禁用句式作为截图回归的负向断言；它们不是用户可见文案。
- 机器码只保留在内部错误识别、审计和 MCP 协议层。新增 `humanizeToolError` 对中文前缀中的嵌入机器码进行识别；`frontend/js/api.mjs` 将无说明的 API 错误码转换为中文影响说明和恢复建议。
- `scripts/verify-task-layout.mjs` 的失败任务样例已从机器码改为可读中文说明，并断言截图中不出现机器码。
- `scripts/verify-mobile-layout.mjs`、`scripts/verify-menu-layout.mjs` 与 CI 截图统一使用 `zh-CN`；菜单断言同步改为中文。

截图复核证据：

- CI Run [51728034929](https://github.com/tianxin1300/openmanus-v2/actions/runs/51728034929)，UI 截图 Job SUCCESS。
- Artifact：`openmanus-v2-ui-screenshots`，44 张 PNG，Artifact ID `17825842220`。
- 已逐张检查 44 张截图；文件菜单、插件面板、设置、任务错误、移动端和桌面布局均无机器码或英文步骤名。
- 新增 `running-message-flow.png`：完整呈现连续三次提问、真实章节进度、具体纠偏内容、取消结果和文件保留说明。
- `running_message_flow_copy_and_progress` 检查 SUCCESS；步骤名均为中文。
- 与基线 `056fe8e1f46c93fa95aa7a8f29ede8805f4bd6f2` 比较：390px 与 428px 两个首页视口均为 0 像素差异。

## 7. 本轮错误文案回归

`tests/l1/runtime-fallback-copy.test.mjs` 另验证：
1. 中文错误前缀中夹带机器码时，用户仍只看到中文解释。
2. 60 秒步骤超时说明模型切换重试和当前步骤未完成。
3. 浏览器 API 对机器码和混合错误消息统一返回中文影响说明与恢复建议。
4. 初始任务计划失败写入任务卡的是可读错误说明，机器码仅保留在内部 `errorCode` 字段。

