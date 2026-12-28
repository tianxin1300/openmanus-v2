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
import { buildFailureReport, buildWriteReport, humanToolLabel, isFullSha } from "./write-report.mjs";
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
  approvedAlreadyEmitted = false,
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
    const reply = "写操作「" + humanToolLabel(toolName) + "」没有执行：" + humanizeToolError("non_main_branch_required").humanMessage;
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
    ...(approvedAlreadyEmitted ? [] : [{ type: "tool.approval.approved", data: { toolCallId: execCallId, tool: toolName, target: writeTarget, args: summarizeToolPayload(args, 400) } }]),
    { type: "tool.call.started", data: { toolCallId: execCallId, tool: toolName, target: writeTarget, args: summarizeToolPayload(args, 400) } },
  ]);

  let execResult;
  let parsedExec = null;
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
    parsedExec = parseMcpToolObject(execResult);
    // An MCP error shape is a failure, never 已执行.
    if (execResult?.isError || (parsedExec && typeof parsedExec.error === "string" && parsedExec.error)) {
      throw new Error(parsedExec?.error || "mcp_tool_error:" + toolName);
    }
  } catch (err) {
    const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: false, target: writeTarget, durationMs: Date.now() - execStartedMs, error: safeErr } },
    ]);
    const failReply = buildFailureReport({ what: "「" + humanToolLabel(toolName) + "」没做成：" + humanizeToolError(safeErr).humanMessage, repoChanged: false, next: "点重试，我会从这一步接着来；如果还是不行，把要求换个说法再发一次。" });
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
    verification = { verified: false, verifyTool: "readback", data: null, summary: "重新打开检查时出了问题，没能确认结果。" };
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: verifyCallId, parentToolCallId: execCallId, tool: "readback", ok: false, target: writeTarget, durationMs: Date.now() - verifyStartedMs, error: safeErr } },
    ]);
  }

  const gate = assertWriteCompletionEvidence({ toolName, execResult, verification });
  const gateFiles = [...new Set([
    ...(Array.isArray(parsedExec?.changed_paths) ? parsedExec.changed_paths : []),
    ...(Array.isArray(args.patches) ? args.patches.map((patch) => patch?.path) : []),
    args.path, args.to_path,
  ].map((path) => String(path || "").trim()).filter(Boolean))];
  if (!gate.ok) {
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: false, target: writeTarget, changedPaths: gateFiles, verified: false, branch: args.branch || null, durationMs: Date.now() - execStartedMs, error: gate.reason } },
    ]);
    const reply = buildFailureReport({ what: "这一步我做完了动作，但重新打开检查时没对上，所以不能说它已经完成。", repoChanged: null, next: "先别重复发同样的要求；告诉我你看到的结果，我先核对仓库里现在到底是什么状态。" });
    const saved = await persist({ reply, kind: "chat", thread: targetTask, modelUsed: null, pendingAction: null, execution: { ok: false, toolName, result: { ok: false, decision: "approved", tool: toolName, verified: false, error: gate.reason, message: reply } } });
    return json({
      kind: "chat", ok: false, execStatus: 502, reply, verified: false, verificationError: gate.reason, pendingAction: null, pendingActionCleared: true,
      ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
    });
  }

  const readbackPr = toolName === "close_pr" || toolName === "merge_pr"
    ? prObjectFromReadback(verification.data, args.pr_number)
    : null;
  // Invariant 1/4/7: the approved-write report is assembled by the
  // server from execution + readback evidence (branch/files/full
  // SHA/readback). The provider-drafted narration that could omit
  // the SHA is deleted; deferReport turns get the same evidence in
  // the tool result and finalizeAssistantReply re-asserts it.
  const isVerified = Boolean(verification?.verified);
  const writeFiles = [...new Set([
    ...(Array.isArray(parsedExec?.changed_paths) ? parsedExec.changed_paths : []),
    ...(Array.isArray(args.patches) ? args.patches.map((patch) => patch?.path) : []),
    args.path, args.to_path,
  ].map((path) => String(path || "").trim()).filter(Boolean))];
  let commitSha = [parsedExec?.commit_sha, parsedExec?.head_sha, parsedExec?.commit?.sha,
    verification.data?.commit?.sha, verification.data?.merge_commit_sha, readbackPr?.merge_commit_sha]
    .map((sha) => String(sha || "").trim()).find(isFullSha) || "";
  const fileWrite = ["create_file", "update_file", "patch_file", "move_file", "batch_patch", "delete_file", "create_branch"].includes(toolName);
  if (fileWrite && !commitSha && args.branch) {
    try {
      const head = parseMcpToolObject(await callTool(env, "get_branch", { repo: targetRepo, branch: args.branch }, scope));
      if (isFullSha(head?.commit?.sha)) commitSha = head.commit.sha;
    } catch { /* report states the missing SHA honestly */ }
  }
  await emitThreadEvents(env, targetTask, [
    { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: true, target: writeTarget, changedPaths: writeFiles, verified: isVerified, branch: args.branch || null, ...(commitSha ? { after_sha: commitSha } : {}), durationMs: Date.now() - execStartedMs, result: summarizeToolPayload(parsedExec, 500) } },
  ]);
  let reply;
  if (fileWrite) {
    reply = buildWriteReport({
      branch: args.branch || "", files: writeFiles, commitSha,
      readback: { verified: isVerified, summary: verification.summary },
    });
  } else {
    const what = toolName === "close_pr" && args.pr_number ? "关闭 PR #" + args.pr_number
      : toolName === "merge_pr" && args.pr_number ? "合并 PR #" + args.pr_number
      : humanToolLabel(toolName);
    reply = [
      "已经处理好了。", "",
      "- 做了什么：" + what,
      "- 检查：" + (isVerified ? "我重新确认过，现在的状态对得上。" : "没能确认，所以先别把这次当成已经完成。"),
      "- 提交编号：" + (isFullSha(commitSha) ? "`" + commitSha + "`" : "这次没有新的提交编号。"),
    ].join("\n");
  }

  const clearedPr = toolName === "close_pr" && readbackPr?.state === "closed";
  if (clearedPr && targetTask?.taskId && env?.TASKS) {
    await updateTaskRecord(env, targetTask, null, { boundPr: null, inheritPr: null, pendingAction: null }).catch(() => {});
  }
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
    execution: { ok: true, toolName, branch: args.branch || null, afterSha: commitSha || null, changedPaths: writeFiles,
      result: { ok: true, decision: "approved", tool: toolName, verified: isVerified, verification: verification.summary, branch: args.branch || null, commit_sha: commitSha || null, after_sha: commitSha || null, changed_paths: writeFiles, pr: readbackPr, message: reply } },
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