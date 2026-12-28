# 裸错误码清单（第三段清仓，铁律四/七）

扫描口径：`src/**/*.mjs` 中 `json({ ... error: "..." })` 字面量出口、
`Response.json({ ... error: "..." })` 出口，以及前端 `error.message`
渲染出口。结论：用户可见出口全部有人话 `message`；仅 Durable Object
内部 RPC 保留裸码，理由见下。自动化断言在
`tests/l1/persistent-loop-stage3.test.mjs`（扫描覆盖断言）。

## 用户可见出口：中央注入，不逐处补文案

所有用户可见 JSON 出口统一走 `src/shared/http.mjs` 的 `json()`。
body 只有机器码 `error` 且没有
`message`/`reply` 时，`json()` 从 `src/shared/error-copy.mjs`
注入人话 `message`（已知码逐条文案，未知码按后缀分类
`_not_found/_denied/_required/_invalid/_timeout/_conflict/
_exceeded/_unavailable/_failed` 与 HTTP 状态兜底）。调用方已带
`message`/`reply` 的保持原文。`error` 码本身保留给机器与审计，
前端只渲染 `message`。

字面量裸码出口共 171 处、15 个文件，全部经上述注入覆盖
（动态 `error: <变量>` 出口同理，运行时按码值注入）：

| 文件 | 处数 |
| --- | ---: |
| src/orchestrator/tasks.mjs | 47 |
| src/orchestrator/entry.mjs | 25 |
| src/orchestrator/evidence.mjs | 17 |
| src/workspace/runner-stream.mjs | 14 |
| src/orchestrator/github-app.mjs | 13 |
| src/orchestrator/secret-bindings.mjs | 11 |
| src/orchestrator/deploy.mjs | 10 |
| src/orchestrator/approval-decision.mjs | 8 |
| src/orchestrator/running-message.mjs | 8 |
| src/orchestrator/approval-expiry.mjs | 4 |
| src/orchestrator/task-diagnostics.mjs | 4 |
| src/index.mjs | 3 |
| src/orchestrator/chat-turn.mjs | 3 |
| src/orchestrator/settings.mjs | 2 |
| src/orchestrator/tool-loop-write.mjs | 2 |

内部服务契约 `{ ok:false, code }`（`src/orchestrator/self-check.mjs`、
`src/orchestrator/mcp-task-status.mjs`）保持精确形状不注入：调用方是
服务令牌持有者，`code` 是机器契约（如 task-status 跨用户/跨仓库/
不存在必须逐字一致防枚举），不直达浏览器。

## 保留裸码的内部接口（不直达用户）

`Response.json({ error })` 共 36 处，只在 Durable Object 内部 RPC
层，浏览器永远拿不到这些响应体；上层把它们转成抛错后由
`src/index.mjs` 顶层 `humanizeToolError` 或工具层人话化再出口：

| 文件 | 处数 | 保留理由 |
| --- | ---: | --- |
| src/workflow/task-record.mjs | 28 | TaskRecord DO 内部 RPC；错误码是状态机/版本冲突的机器契约，上层 `updateTaskRecord` 按码分支处理 |
| src/audit/audit-record.mjs | 5 | AuditRecord DO 内部 RPC；审计写入失败由上层 fail-closed 人话出口 |
| src/workflow/connection-record.mjs | 3 | ConnectionRecord DO 内部 RPC；同上 |

其余非 HTTP 出口不在用户可见范围：MCP 工具结果里的 `error`
（模型面，由工具循环人话化后进事件/回复）、审计事件码、
`throw new Error("<code>")`（顶层与工具层统一人话化）、
`frontend/js/fixture.mjs` 中的示例代码字符串（演示内容，非错误出口）。

## 前端 error.message 出口复核

前端所有 fetch 只经 `frontend/js/api.mjs` 的 `request()`：非 2xx
用 `fallbackErrorMessage`（已知码文案优先、服务端人话 message
次之、状态兜底），传输失败用 `humanizeTransportError` 分类人话，
所以各处 `error.message` 渲染（app/approval-card/context-sheet/
file-viewer/item-sheet/progress/settings-sheet/task-actions/
tools-sheet）拿到的恒为人话。第三段另清掉三类直渲染裸码：
api 层对 2xx body 的 `error` 码补 `message`（冻结文件 settings-sheet
的 `res?.message || res?.error` 因此恒走 message）、task-actions/progress 的
`task.error`/`rec.error`、task-panel 工具行 `data.error`，统一经
`frontend/js/i18n.mjs` 的 `humanErrorText` 守卫（机器码形状一律
换人话兜底）。

## 终态文案类（2026-12-28 11:33 复测补漏）

原扫描口径只覆盖 `json({error})` 出口，漏了**终态回复文案**一类：
`humanizeToolError` 的兜底分支、`error-copy.mjs`/`frontend/js/api.mjs`
的未知码兜底、`task-actions` 的 FAILED 兜底。11:33 长任务失败时
用户看到的正是这一类：「系统未能完成当前操作本次步骤未完成，任务
尚未交付；请查看失败步骤和审计记录……」语义重复且让用户查审计。

补漏规则：终态文案只说三件事——这一步没完成、没有确认执行成功、
下一步点重试从失败步续跑（或确认目标后重发）。禁止「请查看失败
步骤/审计记录/任务详情」式甩锅文案，禁止同义重复。自动化断言在
`tests/l1/long-task-enqueue-race.test.mjs`（humanize 兜底与状态冲突
映射不含审计/失败步骤字样）。
