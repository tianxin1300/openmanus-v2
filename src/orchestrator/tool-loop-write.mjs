import { callGithubMcpTool } from "../tools/github.mjs";
import {
  assertWriteCompletionEvidence,
  classifyMcpTool,
  normalizePrArgs,
  parseMcpToolObject,
  requiredCapabilityForTool,
  summarizeToolPayload,
  verifyMcpWriteReadback,
} from "../tools/mcp-catalog.mjs";
import { updateTaskRecord, getTaskRecord } from "../workflow/task-store.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { authorize } from "./principal.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { buildApprovalCard } from "./approval-card.mjs";
import { ensureWriteBranch, isValidBranchName, resolveWriteBranch } from "./branch-fallback.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { json } from "../shared/http.mjs";
import {
  READBACK_TOOL_MAP,
  emitThreadEvents,
  extractReadOutcome,
  extractTargetMeta,
  safeAudit,
  prObjectFromReadback,
} from "./tool-loop-helpers.mjs";

// Approved MCP write execution + readback verification. Moved verbatim from
// tool-loop.mjs to keep that file within the 500-line budget.
export async function executeApprovedMcpWrite({
  env,
  user,
  repo,
  task,
  conversationThread,
  pendingAction,
  provider,
  boundPayload = {},
  persist,
  callTool = callGithubMcpTool,
  deferReport = false,
  ensureWriteBranchImpl = ensureWriteBranch,
}) {
  const targetTask = conversationThread || task;
  const toolName = String(pendingAction?.knownParams?.toolName || "").trim();
  const args = normalizePrArgs(toolName, pendingAction?.knownParams?.args || {}, repo);
  const targetRepo = args.repo || repo;
  if (!toolName || classifyMcpTool(toolName) === "forbidden") {
    return json({ error: "tool_forbidden", message: "该工具不允许在对话中执行。" }, 403);
  }
  // Defense for cards issued before the placeholder gate: never execute
  // a sick branch at the MCP, and say so in human words with next step.
  if (typeof args.branch === "string" && args.branch.trim() && !isValidBranchName(args.branch)) {
    const reply = "写操作「" + toolName + "」没有执行：" + humanizeToolError("non_main_branch_required").humanMessage;
    const saved = await persist({ reply, kind: "chat", thread: targetTask, modelUsed: null, pendingAction: null, execution: { ok: false, toolName } });
    return json({ kind: "chat", ok: false, execStatus: 422, reply, verified: false, pendingAction: null, pendingActionCleared: true, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}) });
  }
  const access = await githubAppAccess(env, user, targetRepo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "仓库授权校验未通过。" }, access.status || 403);
  const cap = requiredCapabilityForTool(toolName);
  const resource = { tenantId: user.userId, projectId: targetRepo, resourceId: targetTask.taskId };
  if (!authorize(user, cap, resource).allowed) {
    return json({ error: "policy_denied", message: "当前账号没有执行该写操作的权限。" }, 403);
  }

  // Preserve the model tool_call_id from the approval request so the
  // summary row created by tool.approval.requested updates in place.
  const execCallId = String(pendingAction?.knownParams?.toolCallId || "").trim() || "write-" + crypto.randomUUID().slice(0, 8);
  // Signed tools (blob_upload_*) require the full {user, task, repo} scope;
  // task.repo/task.userId must align with the approved args.repo.
  const scope = { user, task: targetTask, repo: targetRepo };
  const execStartedMs = Date.now();
  const writeTarget = extractTargetMeta(args, targetRepo);
  await emitThreadEvents(env, targetTask, [
    { type: "tool.approval.approved", data: { toolCallId: execCallId, tool: toolName, target: writeTarget, args: summarizeToolPayload(args, 400) } },
    { type: "tool.call.started", data: { toolCallId: execCallId, tool: toolName, target: writeTarget, args: summarizeToolPayload(args, 400) } },
  ]);

  let execResult;
  try {
    // Dependency order: branch-scoped writes first establish the
    // branch (create + read-back confirm), serially, in this same
    // approved batch. A legacy create_branch card executes as
    // ensure-on-the-server-branch: the model-chosen name is ignored,
    // the card branch is what gets created and verified.
    const branchScoped = /^(?:create_file|update_file|patch_file|move_file|batch_patch|create_branch)$/.test(toolName);
    if (branchScoped) {
      const branch = resolveWriteBranch({ boundBranch: pendingAction?.knownParams?.branch || args.branch, taskId: targetTask.taskId });
      args.branch = branch;
      const ensured = await ensureWriteBranchImpl({ env, repo: targetRepo, branch, task: targetTask, callTool });
      if (toolName === "create_branch") {
        execResult = { content: [{ type: "text", text: JSON.stringify({ branch, head_sha: ensured.headSha, created: ensured.created, verified: true }) }] };
      }
    }
    if (!execResult) execResult = await callTool(env, toolName, args, scope);
    const parsedExec = parseMcpToolObject(execResult);
    // An MCP error shape is a failure, never 已执行.
    if (execResult?.isError || (parsedExec && typeof parsedExec.error === "string" && parsedExec.error)) {
      throw new Error(parsedExec?.error || "mcp_tool_error:" + toolName);
    }
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: true, target: writeTarget, durationMs: Date.now() - execStartedMs, result: summarizeToolPayload(parsedExec, 500) } },
    ]);
  } catch (err) {
    const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: false, target: writeTarget, durationMs: Date.now() - execStartedMs, error: safeErr } },
    ]);
    const failReply = "写操作「" + toolName + "」没有完成：" + humanizeToolError(safeErr).humanMessage;
    const saved = await persist({ reply: failReply, kind: "chat", thread: targetTask, modelUsed: null, pendingAction: null, execution: { ok: false, toolName, result: { ok: false, decision: "approved", tool: toolName, error: safeErr, message: failReply } } });
    return json({
      kind: "chat", ok: false, execStatus: 502, reply: failReply, verified: false, pendingAction: null, pendingActionCleared: true,
      ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
    });
  }

  const verifyCallId = "verify-" + crypto.randomUUID().slice(0, 8);
  const verifyStartedMs = Date.now();
  let verification;
  try {
    const expectedVerifyTool = READBACK_TOOL_MAP[toolName] || null;
    if (expectedVerifyTool) {
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.started", data: { toolCallId: verifyCallId, parentToolCallId: execCallId, tool: expectedVerifyTool, target: writeTarget, args: summarizeToolPayload(args, 400) } },
      ]);
    }
    verification = await verifyMcpWriteReadback({ env, toolName, args, scope, callTool, execResult });
    if (verification.verifyTool) {
      const readOutcome = extractReadOutcome(verification.verifyTool, verification.data, writeTarget.pr_number);
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.finished", data: { toolCallId: verifyCallId, parentToolCallId: execCallId, tool: verification.verifyTool, ok: verification.verified, target: writeTarget, durationMs: Date.now() - verifyStartedMs, ...(readOutcome ? { outcome: readOutcome } : {}), result: summarizeToolPayload(verification.data, 500) } },
      ]);
    }
  } catch (err) {
    const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
    verification = { verified: false, verifyTool: "readback", data: null, summary: "回读验证异常：" + safeErr };
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: verifyCallId, parentToolCallId: execCallId, tool: "readback", ok: false, target: writeTarget, durationMs: Date.now() - verifyStartedMs, error: safeErr } },
    ]);
  }

  const gate = assertWriteCompletionEvidence({ toolName, execResult, verification });
  if (!gate.ok) {
    const reply = "写操作已调用但未通过回读验证，不能报告完成：" + verification.summary;
    const saved = await persist({ reply, kind: "chat", thread: targetTask, modelUsed: null, pendingAction: null, execution: { ok: false, toolName, result: { ok: false, decision: "approved", tool: toolName, verified: false, error: gate.reason, message: reply } } });
    return json({
      kind: "chat", ok: false, execStatus: 502, reply, verified: false, verificationError: gate.reason, pendingAction: null, pendingActionCleared: true,
      ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
    });
  }

  const readbackPr = toolName === "close_pr" || toolName === "merge_pr"
    ? prObjectFromReadback(verification.data, args.pr_number)
    : null;
  let reply = "";
  // Segment 2: when the chat loop resumes into a report round, that
  // round narrates from the tool result — no interim model narration.
  if (provider?.complete && !deferReport) {
    try {
      const drafted = await provider.complete([
        { role: "system", content: "根据真实执行和回读验证证据，用简短自然中文告知用户结果。若 verified 为 false 必须明确说明未回读，不得编造或宣称已验证通过。" },
        { role: "user", content: JSON.stringify({ toolName, args, executionOk: true, verified: Boolean(verification?.verified), verification: verification.summary, pr: readbackPr }) },
      ], { timeoutMs: 20000 });
      reply = String(drafted || "").trim();
    } catch { /* fall back to deterministic evidence reply */ }
  }
  if (!reply) reply = "已执行「" + toolName + "」。" + verification.summary;

  const clearedPr = toolName === "close_pr" && readbackPr?.state === "closed";
  if (clearedPr && targetTask?.taskId && env?.TASKS) {
    await updateTaskRecord(env, targetTask, null, { boundPr: null, inheritPr: null, pendingAction: null }).catch(() => {});
  }
  const isVerified = Boolean(verification?.verified);
  if (!isVerified && !reply.includes("未回读")) reply = reply + "（未回读）";
  await safeAudit(env, targetTask, isVerified ? "mcp.write.verified" : "mcp.write.unverified", { toolName, repo: targetRepo, prNumber: args.pr_number || null, verified: isVerified, unverifiedReason: verification?.unverifiedReason || null });

  const latestThread = targetTask?.taskId
    ? await getTaskRecord(env, user.userId, repo, targetTask.taskId).catch(() => targetTask)
    : targetTask;
  const saved = await persist({
    reply,
    kind: "chat",
    thread: latestThread,
    modelUsed: provider?.lastUsed || null,
    pendingAction: null,
    boundPr: clearedPr ? null : (readbackPr || undefined),
    execution: { ok: true, toolName, branch: args.branch || null,
      result: { ok: true, decision: "approved", tool: toolName, verified: isVerified, verification: verification.summary, branch: args.branch || null, pr: readbackPr, message: reply } },
  });
  return json({
    kind: "chat",
    reply,
    verified: isVerified,
    ...(!isVerified ? { unverified: true, unverifiedReason: verification?.unverifiedReason || "readback_not_verified" } : {}),
    verification: { tool: verification.verifyTool, summary: verification.summary },
    pendingAction: null,
    pendingActionCleared: true,
    toolCalls: [
      { toolCallId: execCallId, tool: toolName, args, ok: true, access: "write_gated" },
      ...(verification.verifyTool ? [{ toolCallId: verifyCallId, tool: verification.verifyTool, ok: true, access: "read" }] : []),
    ],
    ...boundPayload,
    ...(clearedPr ? { boundPr: null, boundPrCleared: true } : readbackPr ? { boundPr: readbackPr } : {}),
    ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
  });
}