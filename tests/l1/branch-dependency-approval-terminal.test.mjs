// 2026-12-28 13:13-13:16 retest regression (invariants 1/2/4/7):
// create_branch + batch_patch split into two cards, model-created
// branch (retest-1228) != server write branch (code/task-aa6bc754a07e,
// never existed) -> batch_patch github_api_http_404 Branch not found,
// card stayed expanded over 当前没有等待批准的操作, timer counted the
// approval wait as work, resend叠加 turns.
import test from "node:test";
import assert from "node:assert/strict";
import { hasWriteBatchIntent } from "../../src/orchestrator/explicit-exec-intent.mjs";
import { rejectSickWriteCall, mcpCardWrites } from "../../src/orchestrator/write-batch.mjs";
import { ensureWriteBranch } from "../../src/orchestrator/branch-fallback.mjs";
import { executeApprovedMcpWrite } from "../../src/orchestrator/tool-loop-write.mjs";
import { verifyMcpWriteReadback, assertWriteCompletionEvidence } from "../../src/tools/mcp-catalog.mjs";
import { approvalPendingBlock } from "../../src/orchestrator/approval-card.mjs";
import { humanizeToolError } from "../../src/orchestrator/humanize-error.mjs";
import { formatWorkSummaryText, resumeApprovalState } from "../../frontend/js/summary-format.mjs";
import { createTaskState, reduceTaskEvent } from "../../frontend/js/task-panel.mjs";
import { resolvedApprovalLinesFromEvents } from "../../frontend/js/approval-card.mjs";
import { runApprovalTerminalCheck } from "../../src/orchestrator/self-check-loop.mjs";
import { githubAppTestBindings } from "../helpers/github-app-access-fixture.mjs";
const ENV = () => ({ ...githubAppTestBindings([REPO]), AUTH_ALLOWED_REPOS: REPO });
const USER = { userId: "user-1", actorId: "user-1", actorType: "user", authnMethod: "cloudflare-access" };

const REPO = "tianxin1300/openmanus-v2";
const SHA = "a".repeat(40);
const mcpText = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj) }] });

test("铁律二 branch+file instruction is one write batch; create_branch rejected regroup, never carded", async () => {
  assert.equal(hasWriteBatchIntent("新建分支 retest-1228，在分支上修改文件 docs/a.md"), true);
  assert.equal(hasWriteBatchIntent("在任务分支创建文件 docs/a.md，内容一行 hi"), true);
  const calls = [], messages = [], events = [];
  const rejected = await rejectSickWriteCall({
    spec: { access: "write_gated" }, toolName: "create_branch", callId: "c1",
    normalizedArgs: { repo: REPO, branch: "retest-1228" },
    writeBatchIntent: true, roundHasWriteIntent: false,
    executedCalls: calls, messages, emitThreadEvents: async (_e, _t, evs) => events.push(...evs),
    env: {}, targetTask: { taskId: "chat-x" }, modelMs: 0,
  });
  assert.equal(rejected, true);
  assert.equal(calls[0].error, "server_branch_tool_rejected");
  assert.equal(events.some((e) => e.type === "tool.approval.requested"), false);
});

test("铁律一/二 ensureWriteBranch creates missing bound branch and read-back confirms before write", async () => {
  const order = [];
  const callTool = async (_e, name, args) => {
    order.push(name + ":" + (args.branch || ""));
    if (name === "get_branch" && args.branch === "code/task-aa6bc754a07e" && order.filter((o) => o.startsWith("create_branch")).length === 0) {
      throw new Error("github_api_http_404:Branch not found");
    }
    if (name === "get_branch") return mcpText({ name: args.branch, commit: { sha: SHA } });
    if (name === "create_branch") return mcpText({ branch: args.branch, head_sha: SHA });
    throw new Error("unexpected " + name);
  };
  const ensured = await ensureWriteBranch({ env: {}, repo: REPO, branch: "code/task-aa6bc754a07e", task: { taskId: "chat-x" }, callTool });
  assert.equal(ensured.created, true);
  assert.equal(ensured.verified, true);
  assert.deepEqual(order, [
    "get_branch:code/task-aa6bc754a07e",
    "get_branch:main",
    "create_branch:code/task-aa6bc754a07e",
    "get_branch:code/task-aa6bc754a07e",
  ]);
});

test("铁律二 approved batch_patch ensures branch serially first, writes, read-back gates 已执行", async () => {
  const order = [];
  const callTool = async (_e, name, args) => {
    order.push(name);
    if (name === "batch_patch") {
      assert.equal(args.branch, "code/task-aa6bc754a07e");
      return mcpText({ branch: args.branch, commit_sha: "b".repeat(40), changed_paths: ["docs/a.md"] });
    }
    if (name === "get_branch") return mcpText({ name: args.branch, commit: { sha: "b".repeat(40) } });
    throw new Error("unexpected " + name);
  };
  let ensuredBranch = null;
  const res = await executeApprovedMcpWrite({
    env: ENV(), user: USER, repo: REPO,
    task: { taskId: "chat-x", repo: REPO }, conversationThread: { taskId: "chat-x", repo: REPO },
    pendingAction: { knownParams: { toolName: "batch_patch", branch: "code/task-aa6bc754a07e", toolCallId: "c1", args: { repo: REPO, branch: "code/task-aa6bc754a07e", patches: [{ path: "docs/a.md", search: "x", replace: "y" }] } } },
    provider: null, persist: async ({ reply }) => ({ taskId: "chat-x", repo: REPO, reply }),
    callTool,
    ensureWriteBranchImpl: async ({ branch }) => { ensuredBranch = branch; order.push("ensure"); return { branch, headSha: SHA, created: true, verified: true }; },
  });
  const body = await res.json();
  assert.equal(ensuredBranch, "code/task-aa6bc754a07e");
  assert.deepEqual(order, ["ensure", "batch_patch", "get_branch"]);
  assert.equal(body.verified, true);
  assert.match(body.reply, /回读验证通过/);
});

test("铁律四/七 MCP error shape and missing readback never report 已执行; copy has no raw code or 重新发送整批", async () => {
  const res = await executeApprovedMcpWrite({
    env: ENV(), user: USER, repo: REPO,
    task: { taskId: "chat-x", repo: REPO }, conversationThread: { taskId: "chat-x", repo: REPO },
    pendingAction: { knownParams: { toolName: "batch_patch", branch: "code/task-x", toolCallId: "c1", args: { repo: REPO, branch: "code/task-x", patches: [{ path: "docs/a.md", search: "x", replace: "y" }] } } },
    provider: null, persist: async ({ reply }) => ({ taskId: "chat-x", repo: REPO, reply }),
    callTool: async () => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "github_api_http_404:Branch not found" }) }] }),
    ensureWriteBranchImpl: async ({ branch }) => ({ branch, headSha: SHA, created: false, verified: true }),
  });
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.match(body.reply, /目标任务分支在 GitHub 上不存在/);
  assert.doesNotMatch(body.reply, /github_api_http_404|原始错误|重新发送整批/);
  assert.equal(assertWriteCompletionEvidence({ toolName: "batch_patch", execResult: {}, verification: { verified: false } }).ok, false);
  assert.equal(assertWriteCompletionEvidence({ toolName: "create_branch", execResult: {}, verification: { verified: false } }).ok, false);
  const { humanMessage } = humanizeToolError("github_api_http_404:Branch not found");
  assert.doesNotMatch(humanMessage, /github_api|重新发送整批/);
});

test("铁律三 batch_patch card previews every patch file", () => {
  const writes = mcpCardWrites({ patches: [{ path: "docs/a.md", search: "x", replace: "y" }, { path: "docs/b.md", search: ["1"], replace: ["2"] }] });
  assert.deepEqual(writes, [{ path: "docs/a.md", content: "y" }, { path: "docs/b.md", content: "2" }]);
});

test("铁律四 create_branch readback verifies branch head", async () => {
  const ok = await verifyMcpWriteReadback({
    env: {}, toolName: "create_branch", args: { repo: REPO, branch: "code/task-x" }, scope: {},
    execResult: mcpText({ branch: "code/task-x", head_sha: SHA }),
    callTool: async () => mcpText({ name: "code/task-x", commit: { sha: SHA } }),
  });
  assert.equal(ok.verified, true);
});

test("卡终态 resolved events collapse to one line per action, refresh-stable", () => {
  const lines = resolvedApprovalLinesFromEvents([
    { seq: 2, type: "tool.approval.resolved", data: { actionId: "pa-1", decision: "approved", tool: "batch_patch", branch: "code/task-x", turnId: "t1" } },
    { seq: 3, type: "tool.approval.resolved", data: { actionId: "pa-1", decision: "approved", tool: "batch_patch", branch: "code/task-x", turnId: "t1" } },
  ]);
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^已批准 · batch_patch · 分支 code\/task-x$/);
});

test("计时口径 approval wait never counts as work, live or replayed", () => {
  const t0 = Date.parse("2026-12-28T12:56:00+08:00");
  const state = createTaskState({ taskId: "chat-x", repo: REPO, turnId: "t1", turnStartedAt: t0 });
  reduceTaskEvent(state, { seq: 1, type: "tool.approval.requested", at: new Date(t0 + 60_000).toISOString(), data: { toolCallId: "c1", tool: "batch_patch" } });
  const waiting = formatWorkSummaryText(state, t0 + 19 * 60_000 + 12_000);
  assert.equal(waiting.label, "等待批准 18分12秒 · 已工作 1分0秒");
  reduceTaskEvent(state, { seq: 2, type: "tool.approval.approved", at: new Date(t0 + 19 * 60_000 + 12_000).toISOString(), data: { toolCallId: "c1", tool: "batch_patch" } });
  state.status = "RUNNING"; state.chatTurnState = "executing"; state.finishedAt = null;
  const running = formatWorkSummaryText(state, t0 + 19 * 60_000 + 42_000);
  assert.match(running.label, /^正在工作 1分30秒/);
  const resumed = { turnStartedAt: t0, steps: [], awaitingSinceMs: t0 + 60_000, timerPausedMs: 0 };
  resumeApprovalState(resumed, { startedAt: t0 + 19 * 60_000, toolCallIds: [] });
  assert.equal(resumed.timerPausedMs, 18 * 60_000);
  assert.equal(resumed.awaitingSinceMs, null);
});

test("等待期新消息拦截口径 pending card blocks other turns only", () => {
  const record = { pendingAction: { status: "pending", actionType: "mcp_write_approval", actionId: "pa-1" }, chatTurn: { state: "awaiting_approval", turnId: "t1" } };
  assert.equal(approvalPendingBlock(record, "t2").error, "approval_pending");
  assert.equal(approvalPendingBlock(record, "t1"), null);
  assert.equal(approvalPendingBlock({ pendingAction: null, chatTurn: { state: "done", turnId: "t1" } }, "t2"), null);
});

test("自检段 approval_terminal_timer_waiting assertions pass", async () => {
  const check = await runApprovalTerminalCheck();
  assert.equal(check.ok, true, JSON.stringify(check));
});
