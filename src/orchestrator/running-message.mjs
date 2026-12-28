import { getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { evaluatePolicy } from "../policy/index.mjs";
import { getProvider } from "../providers/index.mjs";
import { looksLikeCancelIntent, isApprovalPending, AWAITING_APPROVAL_REPLY } from "./pending-action.mjs";
import { parseExplicitExecIntent } from "./explicit-exec-intent.mjs";
import { commandBatchNeedsImpactConfirmation, isCommandExplainIntent, isCommandExecuteIntent, isExplicitHighImpactConfirmation } from "./command-confirmation.mjs";
import { executeConfirmedCommand } from "./command-execution.mjs";
import { inferApprovalDecision } from "./running-semantic-router.mjs";
import { executeApprovedMcpWrite, emitThreadEvents } from "./tool-loop.mjs";
import { afterApprovalDecision, buildChatTurn, chatTurnDecisionPatch, enqueueChatTurn, isTaskIntentMessage, willResumeAfterApproval } from "./chat-loop-runner.mjs";
import { createDeltaQueue } from "./delta-queue.mjs";
import { actor } from "./principal.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { json } from "../shared/http.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs";
import { verifyApprovalBinding } from "./approval-binding.mjs"; import { humanizeToolNamesInText } from "./write-report.mjs";

const ACTIVE_TASK_STATES = new Set(["RECEIVED", "CONTEXT_BOUND", "PLANNED", "AUTHORIZED", "ASSIGNED", "EXECUTING", "VERIFYING"]);

function allowed(user, capability, resource) {
  const principal = {
    tenantId: user.userId, userId: user.userId, actorId: user.actorId,
    actorType: user.actorType, authnMethod: user.authnMethod,
    capabilitySet: [capability], resourceScope: resource,
  };
  return evaluatePolicy({ principal, capability, resource }).allowed;
}

function progressFor(task) {
  const steps = Array.isArray(task.steps) ? task.steps : [];
  const done = steps.filter((step) => step.status === "completed").length;
  const active = steps.find((step) => step.status === "in_progress") || steps.find((step) => step.status === "failed");
  const start = Date.parse(task.createdAt || "");
  const elapsedSeconds = Number.isFinite(start) ? Math.max(0, Math.floor((Date.now() - start) / 1000)) : null;
  const longDoc = task.longDocState;
  const writtenChars = (longDoc?.chaptersEvidence || []).reduce((sum, item) => sum + (Number(item.actualChars) || 0), 0);
  const currentStepNumber = steps.length ? Math.min(done + (active ? 1 : 0), steps.length) : 0;
  const waitingFor = task.status === "EXPIRED" ? "等待审批已过期，已保留 Diff、PR 与审计证据"
    : task.status === "CANCELLED" ? "任务已停止"
    : task.status === "AWAITING_APPROVAL" ? "等待你审批代码变更"
      : task.deployStatus === "pending" ? "生产部署流水线返回结果"
        : task.status === "VERIFYING" ? "自动化验证结果"
          : task.status === "EXECUTING" && task.longDoc?.enabled ? "模型返回本章正文或章节结构"
            : task.status === "EXECUTING" ? "模型返回当前步骤结果"
              : task.status === "DELIVERED" ? "没有待办，任务已交付"
                : active ? "当前步骤完成后继续" : "下一步调度";
  return {
    completedSteps: done,
    totalVisibleSteps: steps.length,
    currentStepNumber,
    currentStep: active?.title || (task.status === "VERIFYING" ? "检查文件和测试" : "准备下一步"),
    waitingFor,
    elapsedSeconds,
    ...(longDoc ? {
      chapter: Math.min((longDoc.currentChapterIndex || 0) + 1, longDoc.totalChapters || (longDoc.currentChapterIndex || 1)),
      totalChapters: longDoc.totalChapters || null,
      writtenChars,
      file: longDoc.path || null,
    } : {}),
  };
}

function formatProgress(progress) {
  const elapsed = progress.elapsedSeconds === null ? "耗时暂不可用" : "已耗时 " + progress.elapsedSeconds + " 秒";
  const longDoc = progress.totalChapters
    ? "；长文第 " + progress.chapter + "/" + progress.totalChapters + " 章，已写约 " + progress.writtenChars + " 字"
    : "";
  const step = progress.totalVisibleSteps ? "第 " + progress.currentStepNumber + "/" + progress.totalVisibleSteps + " 步" : "步骤尚未生成";
  return "当前任务进度：" + step + "，已完成 " + progress.completedSteps + " 项，当前步骤「" + progress.currentStep + "」；目前在等：" + progress.waitingFor + "；" + elapsed + longDoc + "。";
}

function filesOnBranch(task) {
  const paths = new Set((Array.isArray(task.diff) ? task.diff : []).map((item) => item?.path).filter(Boolean));
  if (task.longDocState?.path && task.longDocState?.writtenToBranch) paths.add(task.longDocState.path);
  return [...paths];
}

function buildCancelReply(task, progress) {
  const completed = (task.steps || []).filter((step) => step.status === "completed");
  const active = (task.steps || []).find((step) => step.status === "in_progress");
  const files = filesOnBranch(task);
  const chapterCount = task.longDocState?.completedChapters?.length || 0;
  const where = active?.title ? "停止时正在「" + active.title + "」" : "停止时没有正在运行的步骤";
  const fileText = files.length
    ? "已写入 " + files.join("、") + "；这些改动保留在分支「" + (task.branch || "尚未创建") + "」上，没有自动删除。"
    : "尚未落盘文件改动，没有需要保留或丢弃的文件。";
  const chapterText = task.longDocState ? "已完成 " + chapterCount + " 章，累计约 " + progress.writtenChars + " 字。" : "";
  const nextStep = task.longDocState ? "下一步可从第 " + (chapterCount + 1) + " 章继续，或先检查已保留的论文文件。" : "下一步可先查看分支改动，再决定是否重新发起任务。";
  return "任务已停止。已完成 " + completed.length + " 项；" + where + "。" + chapterText + fileText + nextStep + "当前任务状态为“已取消”。";
}

function buildTaskContextBlock(task, progress) {
  const parts = [
    "当前绑定任务 ID：" + task.taskId,
    "任务状态：" + task.status,
    "任务目标：" + String(task.instruction || ""),
    "关联分支：" + (task.branch || task.boundBranch || "未创建（只读命令默认在 main 执行，不新建分支）"),
    "关联 PR：" + (task.pr?.number ? "#" + task.pr.number + " (" + (task.pr.state || "unknown") + ")" : (task.boundPr?.number ? "#" + task.boundPr.number : "无")),
    "已有改动文件：" + (filesOnBranch(task).join("、") || "尚无"),
    formatProgress(progress),
  ];
  return parts.join("\n");
}

function formatHistory(messages) {
  if (!Array.isArray(messages) || !messages.length) return [];
  return messages.slice(-10)
    .filter((item) => item?.role && typeof item?.content === "string" && item.content.trim())
    .map((item) => ({ role: item.role === "assistant" ? "assistant" : "user", content: item.content.slice(0, 2500) }));
}

function appendTurn(task, turnId, message, reply) {
  let messages = upsertTurnMessage(task.messages || [], { role: "user", content: message, ...(turnId ? { turnId } : {}), deliveryState: "synced", at: new Date().toISOString() });
  if (reply) messages = upsertTurnMessage(messages, { role: "assistant", content: reply, ...(turnId ? { turnId } : {}), deliveryState: "synced", at: new Date().toISOString() });
  return messages;
}

// Persistent resolved-card event: refresh/hydrate rebuilds the one-line
// summary from this event, in timeline order, never from memory.
async function emitApprovalResolved(env, task, turnId, { actionId = null, toolCallId = null, decision, branch = null, commands = [], tool = "workspace_exec" }) {
  await emitThreadEvents(env, task, [{ type: "tool.approval.resolved", data: { turnId: turnId || task.chatTurn?.turnId || null, actionId, toolCallId, decision, branch, commands, tool } }]).catch(() => {});
}

// Segment 2: a resumed model turn answers 202 queued_task so the
// existing frontend waiter collects chat.turn.finished for the
// original turnId; a settled turn answers its final reply inline.
function decisionResponse({ next, fields, progress, reply, route = "approval", status = 200 }) {
  if (fields?.resumed) {
    return json({ kind: "queued_task", threadId: next.taskId, taskId: next.taskId, turnId: fields.turnId, task: next, status: next.status, threadStatus: next.status, progress, route, resumed: true, chatTurnState: fields.chatTurnState }, 202);
  }
  return json({ kind: "running_chat", taskId: next.taskId, status: next.status, route, task: next, turnId: fields?.turnId || null, progress, pendingAction: null, pendingActionCleared: true, reply, ...(fields || {}) }, status);
}

async function resolveCommandPending({ env, user, repo, task, message, progress, provider, executeWorkspace, callTool, turnId = null }) {
  const commands = (Array.isArray(task.pendingAction.knownParams?.commands) && task.pendingAction.knownParams.commands.length
    ? task.pendingAction.knownParams.commands
    : [task.pendingAction.knownParams?.command || ""]).map((c) => String(c)).filter(Boolean);
  const command = commands.join(" && ");
  if (isCommandExplainIntent(message)) {
    let explanation = "";
    try {
      explanation = await provider.complete([
        { role: "system", content: "解释该命令的作用、关键参数、影响和风险，不执行命令。使用中文回复。\nCommand: " + command },
        { role: "user", content: "请解释这条命令。" },
      ], { timeoutMs: 30000 });
    } catch (error) {
      explanation = humanizeToolError(error, { repo }).humanMessage;
    }
    const reply = humanizeToolNamesInText(String(explanation || "").trim()) + "\n\n" + formatProgress(progress);
    const next = await updateTaskRecord(env, task, null, { messages: appendTurn(task, turnId, message, reply), lastTurnId: turnId }).catch(() => task);
    return json({ kind: "running_chat", taskId: task.taskId, status: task.status, task: next, turnId, progress, pendingAction: task.pendingAction, reply });
  }
  if (commandBatchNeedsImpactConfirmation(commands) && (!task.pendingAction.impactConfirmed || !isExplicitHighImpactConfirmation(message))) {
    const pendingAction = { ...task.pendingAction, impactConfirmed: true };
    const clarifyReply = "该命令涉及删除、覆盖、权限变更或生产影响。目标仓库「" + repo + "」、分支「" + (task.branch || "未创建") + "」。请再次明确回复「确认影响并执行」或通过审批卡片批准；未收到确认前不会执行。\n\n" + formatProgress(progress);
    const next = await updateTaskRecord(env, task, null, { pendingAction, messages: appendTurn(task, turnId, message, clarifyReply), lastTurnId: turnId });
    return json({
      kind: "running_clarify", taskId: task.taskId, status: next.status, task: next, progress, pendingAction,
      reply: clarifyReply, turnId,
    });
  }
  const toolCallId = task.pendingAction.knownParams?.toolCallId || null;
  const bindingCheck = await verifyApprovalBinding(task.pendingAction.knownParams?.approvalBinding || task.pendingAction.approvalCard?.approvalBinding, {
    commands,
    fileWrites: task.pendingAction.knownParams?.fileWrites || [],
    patchBlobSha: task.pendingAction.knownParams?.patchBlobSha || "",
  });
  if (!bindingCheck.ok) {
    const reply = "批准的内容和现在要执行的不一致（" + bindingCheck.reasons.join("；") + "），整批已拒绝、没有执行任何命令。请重新发起写批，核对新审批卡后再批准。";
    const resume = willResumeAfterApproval(task, null);
    const next = await updateTaskRecord(env, task, null, { pendingAction: null, messages: appendTurn(task, turnId, message, resume ? null : reply), lastTurnId: turnId, ...chatTurnDecisionPatch(task, { decision: "void", reply, toolCallIds: task.pendingAction.knownParams?.toolCallIds || [toolCallId].filter(Boolean) }) });
    const fields = await afterApprovalDecision(env, next, { reply, deps: { provider, executeWorkspace, callTool } });
    await emitApprovalResolved(env, next, turnId, { actionId: task.pendingAction.actionId, toolCallId, decision: "void", branch: task.branch || task.boundBranch || null, commands });
    return decisionResponse({ next, fields, progress, reply });
  }
  const startedMs = Date.now();
  await emitThreadEvents(env, task, [
    { type: "tool.approval.approved", data: { actionId: task.pendingAction.actionId, toolCallId, tool: "workspace_exec", commands } },
    { type: "tool.call.started", data: { toolCallId, tool: "workspace_exec", commands } },
  ]).catch(() => {});
  const executionResult = await executeConfirmedCommand({
    env, user, repo, task, commands,
    patchBlobSha: task.pendingAction.knownParams?.patchBlobSha || null,
    fileWrites: task.pendingAction.knownParams?.fileWrites?.length ? task.pendingAction.knownParams.fileWrites : null,
    source: task.pendingAction.knownParams?.source || null, callTool,
    timeoutMs: task.pendingAction.knownParams?.timeoutMs ?? null,
    toolCallId, branch: task.branch, provider, principal: actor(user), executeWorkspace,
    deferReport: willResumeAfterApproval(task, null),
  });
  const execTiming = executionResult.execution || {};
  await emitThreadEvents(env, task, [
    { type: "tool.call.finished", data: { toolCallId: execTiming.tool_call_id || toolCallId, tool: "workspace_exec", ok: executionResult.status < 400, commands, durationMs: execTiming.duration_ms ?? (Date.now() - startedMs), ...(Number.isFinite(execTiming.dispatch_ms) ? { dispatch_ms: execTiming.dispatch_ms } : {}), ...(Number.isFinite(execTiming.runner_ms) ? { runner_ms: execTiming.runner_ms } : {}), ...(Number.isFinite(execTiming.return_ms) ? { return_ms: execTiming.return_ms } : {}) } },
  ]).catch(() => {});
  const resume = willResumeAfterApproval(task, null);
  const reply = resume ? executionResult.reply : executionResult.reply + "\n\n" + formatProgress(progress);
  const exec = executionResult.execution || {};
  const next = await updateTaskRecord(env, task, null, { pendingAction: null, messages: appendTurn(task, turnId, message, resume ? null : reply), lastTurnId: turnId, ...chatTurnDecisionPatch(task, { decision: "approved", reply: executionResult.reply, ok: executionResult.status < 400, branch: exec.branch || task.branch || null, afterSha: exec.after_sha || null, changedPaths: exec.changed_paths?.length ? exec.changed_paths : (task.pendingAction.knownParams?.fileWrites || []).map((w) => w.path).filter(Boolean), toolCallIds: task.pendingAction.knownParams?.toolCallIds || [toolCallId].filter(Boolean), result: { ok: executionResult.status < 400, decision: "approved", branch: exec.branch || task.branch || null, after_sha: exec.after_sha || null, changed_paths: exec.changed_paths?.length ? exec.changed_paths : (task.pendingAction.knownParams?.fileWrites || []).map((w) => w.path).filter(Boolean), verified: exec.verified === true, verification: exec.verification || "", commands, message: executionResult.reply } }) });
  const fields = await afterApprovalDecision(env, next, { reply, deps: { provider, executeWorkspace, callTool } });
  await emitApprovalResolved(env, next, turnId, { actionId: task.pendingAction.actionId, toolCallId, decision: "approved", branch: executionResult.execution?.branch || task.branch || task.boundBranch || null, commands });
  if (fields.resumed) return decisionResponse({ next, fields, progress, reply });
  const kind = executionResult.kind === "clarify" ? "running_clarify" : "running_chat";
  return json({
    kind, taskId: task.taskId, status: next.status, task: next, turnId, progress, hasEvents: Boolean(executionResult.execution),
    reply, ...fields,
  }, executionResult.status || 200);
}

export async function handleRunningTaskMessage(body, env, user, attachments = [], options = {}) {
  const repo = typeof body.repo === "string" ? body.repo.trim() : "";
  const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const turnId = typeof body.turnId === "string" && body.turnId.trim() ? body.turnId.trim() : null;
  if (!repo || !taskId || !message) return json({ error: "task_message_invalid", message: "缺少仓库、任务编号或消息内容。" }, 400);
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "无法确认当前账号仍有权访问这个仓库，请检查 GitHub App 授权范围后重试。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: taskId };
  if (!allowed(user, "chat:send", resource) || !allowed(user, "task:read", resource)) return json({ error: "policy_denied", message: "当前账号没有查看或继续这项任务的权限，任务未被修改。" }, 403);
  const task = await getTaskRecord(env, user.userId, repo, taskId);
  if (!task || task.userId !== user.userId || task.repo !== repo) return json({ error: "task_not_found", message: "找不到这项任务，或任务不属于当前账号；没有执行任何改动。" }, 404);
  if (!allowed(user, "audit:append", resource)) return json({ error: "policy_denied", message: "当前账号没有记录任务操作的权限，任务未被修改。" }, 403);

  const progress = progressFor(task);
  let provider = options.provider || null;
  if (!provider) {
    try {
      provider = getProvider(env, {
        preferredProvider: task.preferredProvider || undefined,
        preferredModel: task.preferredModel || undefined,
        providerOrder: Array.isArray(task.providerOrder) ? task.providerOrder : undefined,
        taskMode: true,
        rotateKeysOn429: typeof task.rotateKeysOn429 === "boolean" ? task.rotateKeysOn429 : true,
      });
    } catch (error) {
      // An explicit write batch approval/report needs no model at all.
      if (task.pendingAction?.knownParams?.source !== "explicit_write_batch" && !parseExplicitExecIntent(message)) throw error;
    }
  }

  // 1) Resolve an existing pending tool/command approval if the user replied explicitly.
  const pending = task.pendingAction;
  if (pending?.status === "pending" && ["CANCELLED", "FAILED", "EXPIRED", "TIMED_OUT"].includes(task.status) && !looksLikeCancelIntent(message)) {
    const reply = "任务已停止，待批卡片已作废，这次没有执行任何操作。发新消息就能开始下一轮。";
    const next = await updateTaskRecord(env, task, null, { pendingAction: null, messages: appendTurn(task, turnId, message, reply), lastTurnId: turnId, ...chatTurnDecisionPatch(task, { decision: "void", reply }) }).catch(() => task);
    await emitApprovalResolved(env, next, turnId, { actionId: pending.actionId, toolCallId: pending.knownParams?.toolCallId || null, decision: "void", branch: task.branch || task.boundBranch || null, commands: pending.knownParams?.commands || [], tool: pending.knownParams?.toolName || "workspace_exec" });
    return json({ kind: "running_chat", taskId, status: next.status, route: "approval_void", task: next, turnId, progress, pendingAction: null, pendingActionCleared: true, reply });
  }
  if (pending && pending.status === "pending" && !parseExplicitExecIntent(message)) { // new explicit write batch never consumed as approval of the old card
    const decision = inferApprovalDecision(message);
    if (pending.actionType === "command_confirmation" && !looksLikeCancelIntent(message) && (isCommandExplainIntent(message) || isCommandExecuteIntent(message) || decision === "approve")) {
      if (!allowed(user, "task:advance", resource)) return json({ error: "policy_denied" }, 403);
      return resolveCommandPending({ env, user, repo, task, message, progress, provider, executeWorkspace: options.executeWorkspace, callTool: options.callTool, turnId });
    }
    if (pending.actionType === "mcp_write_approval" && (decision === "approve" || decision === "reject")) {
      if (decision === "reject") {
        await emitThreadEvents(env, task, [{ type: "tool.approval.rejected", data: { toolCallId: pending.knownParams?.toolCallId || null, tool: pending.knownParams?.toolName || "" } }]);
        const resume = willResumeAfterApproval(task, null);
        const reply = resume ? "已拒绝该写操作，未对仓库做任何修改。" : "已拒绝该写操作，未对仓库做任何修改。\n\n" + formatProgress(progress);
        const next = await updateTaskRecord(env, task, null, { pendingAction: null, messages: appendTurn(task, turnId, message, resume ? null : reply), lastTurnId: turnId, ...chatTurnDecisionPatch(task, { decision: "rejected", reply, toolName: pending.knownParams?.toolName, toolCallIds: [pending.knownParams?.toolCallId].filter(Boolean) }) });
        const fields = await afterApprovalDecision(env, next, { reply, deps: { provider, executeWorkspace: options.executeWorkspace, callTool: options.callTool } });
        await emitApprovalResolved(env, next, turnId, { actionId: pending.actionId, toolCallId: pending.knownParams?.toolCallId || null, decision: "rejected", branch: pending.knownParams?.branch || task.branch || null, commands: [], tool: pending.knownParams?.toolName || "workspace_exec" });
        return decisionResponse({ next, fields, progress, reply });
      }
      if (!allowed(user, "task:advance", resource)) return json({ error: "policy_denied" }, 403);
      let mcpFields = null;
      const mcpRes = await executeApprovedMcpWrite({
        env, user, repo, task, conversationThread: task, pendingAction: pending, provider,
        boundPayload: { taskId, status: task.status, progress },
        persist: async ({ reply, pendingAction, boundPr, execution = null }) => {
          const resume = willResumeAfterApproval(task, pendingAction);
          const saved = await updateTaskRecord(env, task, null, {
            pendingAction,
            ...(boundPr !== undefined ? { boundPr } : {}),
            messages: appendTurn(task, turnId, message, resume ? null : reply),
            lastTurnId: turnId, ...chatTurnDecisionPatch(task, { decision: "approved", reply, pendingAction, ok: execution?.ok ?? true, toolName: pending.knownParams?.toolName, toolCallIds: [pending.knownParams?.toolCallId].filter(Boolean), branch: execution?.branch || pending.knownParams?.branch || null, ...(execution?.result ? { result: execution.result } : {}) }),
          });
          mcpFields = await afterApprovalDecision(env, saved, { reply, deps: { provider, executeWorkspace: options.executeWorkspace, callTool: options.callTool } });
          return saved;
        },
        callTool: options.callTool,
        deferReport: willResumeAfterApproval(task, null),
      });
      await emitApprovalResolved(env, task, turnId, { actionId: pending.actionId, toolCallId: pending.knownParams?.toolCallId || null, decision: "approved", branch: pending.knownParams?.branch || task.branch || null, commands: [], tool: pending.knownParams?.toolName || "workspace_exec" });
      const mcpBody = await mcpRes.clone().json().catch(() => ({}));
      if (mcpFields?.resumed) return decisionResponse({ next: mcpBody.task || task, fields: mcpFields, progress, reply: mcpBody.reply || "" });
      return json({ ...mcpBody, ...(mcpFields || {}) }, mcpRes.status);
    }
    if (pending.actionType === "command_confirmation" && decision === "reject") {
      await emitThreadEvents(env, task, [{ type: "tool.approval.rejected", data: { toolCallId: pending.knownParams?.toolCallId || null, tool: "workspace_exec", commands: pending.knownParams?.commands || [] } }]);
      const resume = willResumeAfterApproval(task, null);
      const reply = resume ? "已拒绝执行待确认命令。" : "已拒绝执行待确认命令。\n\n" + formatProgress(progress);
      const next = await updateTaskRecord(env, task, null, { pendingAction: null, messages: appendTurn(task, turnId, message, resume ? null : reply), lastTurnId: turnId, ...chatTurnDecisionPatch(task, { decision: "rejected", reply, toolCallIds: pending.knownParams?.toolCallIds || [pending.knownParams?.toolCallId].filter(Boolean) }) });
      const fields = await afterApprovalDecision(env, next, { reply, deps: { provider, executeWorkspace: options.executeWorkspace, callTool: options.callTool } });
      await emitApprovalResolved(env, next, turnId, { actionId: pending.actionId, toolCallId: pending.knownParams?.toolCallId || null, decision: "rejected", branch: task.branch || task.boundBranch || null, commands: pending.knownParams?.commands || [] });
      return decisionResponse({ next, fields, progress, reply });
    }
  }

  if (isApprovalPending(pending) && !looksLikeCancelIntent(message)) {
    const reply = AWAITING_APPROVAL_REPLY;
    const next = await updateTaskRecord(env, task, null, { pendingAction: pending, messages: appendTurn(task, turnId, message, reply), lastTurnId: turnId });
    return json({ kind: "running_chat", taskId, status: next.status, route: "awaiting_approval", task: next, turnId, progress, pendingAction: pending, approvalCard: pending.approvalCard || null, reply });
  }

  // 2) Explicit bare cancellation for an actively running task.
  if (ACTIVE_TASK_STATES.has(task.status) && looksLikeCancelIntent(message)) {
    if (!allowed(user, "task:cancel", resource) || !allowed(user, "task:advance", resource)) return json({ error: "policy_denied" }, 403);
    await auditFor(env, task).write(buildEventEnvelope(task, "task.cancel.requested", {
      completedSteps: progress.completedSteps, files: filesOnBranch(task),
    }));
    const reply = buildCancelReply(task, progress);
    const next = await updateTaskRecord(env, task, "CANCELLED", { cancelRequestedAt: new Date().toISOString(), pendingAction: null, messages: appendTurn(task, turnId, message, reply), lastTurnId: turnId, ...((task.chatTurn && !["done","failed","cancelled"].includes(task.chatTurn.state)) ? { chatTurn: { ...task.chatTurn, state: "cancelled", pendingAction: null, leaseId: null, leaseUntil: null, updatedAt: new Date().toISOString() } } : {}) });
    return json({ kind: "running_cancelled", taskId, status: next.status, route: "cancel", reply, task: next, turnId, progress });
  }

  // 3) Task intent enqueues a durable chatTurn (202 queued_task);
  // the DO chat alarm advances it. Ordinary messages on a bound task
  // stay synchronous zero-tool streaming (invariant 9).
  if (!allowed(user, "provider:invoke", resource)) return json({ error: "policy_denied", message: "当前账号没有调用模型的权限。" }, 403);
  await auditFor(env, task).write(buildEventEnvelope(task, "intent.routed", {
    layer: 1, intent: "single_agent_loop", confidence: 1, taskStatus: task.status, taskBound: true,
  }));
  const boundBranch = task.branch || task.boundBranch || null;
  const boundPayload = { taskId, status: task.status, progress, taskBound: true };
  const historyMsgs = formatHistory((task.messages || []).filter((item) => !turnId || item?.turnId !== turnId));
  const continuityBlock = buildTaskContextBlock(task, progress);
  if (!isTaskIntentMessage({ message, explicitMessage: message, boundBranch, boundPayload: { boundPr: task.boundPr || task.pr || null } })) {
    const startedMs = Date.now();
    const deltaQueue = createDeltaQueue({ emit: (events) => emitThreadEvents(env, task, events), turnId });
    const msgs = [
      { role: "system", content: "你是简洁的工程助手。直接自然回复用户，不调用工具。\n" + continuityBlock },
      ...historyMsgs,
      { role: "user", content: message },
    ];
    const reply = humanizeToolNamesInText(typeof provider?.completeDetailed === "function"
      ? (await provider.completeDetailed(msgs, { timeoutMs: 30000, jsonMode: false, onToken: deltaQueue.onToken(0) })).text
      : await provider.complete(msgs));
    await deltaQueue.flush();
    const modelUsed = provider?.lastUsed || (provider ? { provider: provider.provider, model: provider.model } : null);
    const chatTurn = {
      ...buildChatTurn({ turnId, mode: "chat", resultKindBase: "running", user, message, explicitMessage: message, historyMsgs, continuityBlock, boundBranch, boundPayload, attachments, state: "done", startedAt: new Date(startedMs).toISOString() }),
      round: 1, reply, modelUsed, updatedAt: new Date().toISOString(),
      steps: [{ round: 0, state: "done", model: modelUsed, toolCalls: [], result: String(reply || "").slice(0, 2000), durationMs: Date.now() - startedMs, at: new Date().toISOString() }],
    };
    const next = await updateTaskRecord(env, task, null, {
      messages: appendTurn(task, turnId, message, reply), lastTurnId: turnId, chatTurn, modelUsed,
      attachments: [...(task.attachments || []), ...attachments].slice(-8), updatedAt: chatTurn.updatedAt,
    });
    return json({ kind: "running_chat", taskId, status: next.status, threadStatus: next.status, task: next, turnId, progress, taskBound: true, reply, modelUsed, hasToolCalls: false, routeLane: "chat" });
  }
  const chatTurn = buildChatTurn({
    turnId, mode: "task", resultKindBase: "running", user, message, explicitMessage: message,
    historyMsgs, continuityBlock, boundBranch, boundPayload,
    preferredProvider: task.preferredProvider || "", preferredModel: task.preferredModel || "",
    providerOrder: Array.isArray(task.providerOrder) ? task.providerOrder : undefined,
    rotateKeysOn429: typeof task.rotateKeysOn429 === "boolean" ? task.rotateKeysOn429 : true,
    attachments, env,
  });
  const saved = await enqueueChatTurn({
    env, existing: task, chatTurn,
    deps: { provider, listSpecs: options.listSpecs, callTool: options.callTool, executeWorkspace: options.executeWorkspace, runnerDispatch: options.runnerDispatch },
  });
  return json({ kind: "queued_task", threadId: taskId, taskId, turnId: saved.chatTurn?.turnId || turnId, task: saved, status: saved.status, threadStatus: saved.status, progress, taskBound: true }, 202);
}
