import { getProvider } from "../providers/index.mjs";
import { appendTaskEvents, getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { json, readJson } from "../shared/http.mjs";
import { actor, authorize } from "./principal.mjs";
import { executeConfirmedCommand } from "./command-execution.mjs";
import { executeApprovedMcpWrite, emitThreadEvents } from "./tool-loop.mjs";
import { owned } from "./tasks.mjs";
import { resolveWriteBranch } from "./branch-fallback.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs";
import { verifyApprovalBinding } from "./approval-binding.mjs";
import { resolveApprovalCard } from "./approval-card.mjs";
import { mcpCardWrites } from "./write-batch.mjs";
import { humanToolLabel } from "./write-report.mjs";
import { afterApprovalDecision, chatTurnDecisionPatch, retryChatTurn, willResumeAfterApproval } from "./chat-loop-runner.mjs";

export async function decideTaskApproval(id, request, url, env, user, options = {}) {
  const r = await owned(id, url, env, user, "task:approve");
  if (r.error) return r.error;
  if (!authorize(user, "audit:append", r.resource).allowed) {
    return json({ error: "policy_denied", message: "当前账号没有写入审批审计记录的权限。" }, 403);
  }
  const body = await readJson(request);
  const decision = String(body.decision || "").trim().toLowerCase();
  if (decision !== "approve" && decision !== "reject") {
    return json({ error: "invalid_decision", message: "decision 必须为 approve 或 reject。" }, 400);
  }
  const task = r.task;
  if (["CANCELLED", "FAILED", "EXPIRED", "TIMED_OUT"].includes(task.status)) {
    return json({ error: "approval_void_task_stopped", message: "任务已停止，待批卡片已作废，这次批准没有执行任何操作。", pendingActionCleared: true, approvalCard: resolveApprovalCard(task.pendingAction?.approvalCard || null, "void") }, 409);
  }
  const pendingAction = task.pendingAction;
  // Terminal card state is a server fact the client collapses on:
  // a stale/duplicate click gets pendingActionCleared + the resolved
  // card shape, never a bare error that leaves the card expanded
  // above red text (13:13 retest).
  if (!pendingAction || pendingAction.status !== "pending") {
    return json({ error: "no_pending_approval", message: "这张审批卡已经处理完了，没有重复执行；结果在对话里，刷新后也保持一致。", pendingAction: null, pendingActionCleared: true, approvalCard: resolveApprovalCard(task.pendingAction?.approvalCard || task.chatTurn?.pendingAction?.approvalCard || null, "void") }, 409);
  }
  if (body.actionId && String(body.actionId) !== String(pendingAction.actionId || "")) {
    return json({ error: "approval_action_mismatch", message: "这张审批卡已经过期或被新的待办取代，这次没有执行；请看对话里最新的一张卡。", pendingActionCleared: false, approvalCard: resolveApprovalCard(pendingAction.approvalCard || null, "void") }, 409);
  }
  const baseCard = pendingAction.approvalCard || null;
  const turnId = task.lastTurnId || pendingAction.knownParams?.turnId || null;
  // Segment 2: every decision settles through chatTurnDecisionPatch
  // (tool result appended, executing-resume or done) and
  // afterApprovalDecision (schedule report round / emit finished).
  let decisionFields = {};
  const decisionDeps = { provider: options.provider, listSpecs: options.listSpecs, callTool: options.callTool, executeWorkspace: options.executeWorkspace, runnerDispatch: options.runnerDispatch };
  const persistDecision = async ({ reply, kind = "chat", thread, modelUsed = null, pendingAction: nextPending = null, boundPr, boundBranch, decision = "approved", execution = null }) => {
    const now = new Date().toISOString();
    const target = thread || task;
    const resume = willResumeAfterApproval(target, nextPending);
    // Resumed turns keep the clarify copy until the report round's
    // final reply replaces it; settled turns upsert the final reply
    // under the same turnId (one assistant message per turn).
    const messages = resume ? (target.messages || [])
      : upsertTurnMessage(target.messages || [], { role: "assistant", content: reply, kind, modelUsed, ...(turnId ? { turnId } : {}), deliveryState: "synced", at: now });
    const patch = {
      messages,
      pendingAction: nextPending,
      ...chatTurnDecisionPatch(target, {
        decision, reply, pendingAction: nextPending,
        ok: execution?.ok ?? (decision === "approved"),
        toolName: execution?.toolName || pendingAction.knownParams?.toolName || "workspace_exec",
        toolCallIds: pendingAction.knownParams?.toolCallIds || [pendingAction.knownParams?.toolCallId].filter(Boolean),
        branch: execution?.branch || boundBranch || pendingAction.knownParams?.branch || null,
        afterSha: execution?.afterSha || null, changedPaths: execution?.changedPaths || [],
        ...(execution?.result ? { result: execution.result } : {}),
      }),
      ...(boundPr !== undefined ? { boundPr } : {}),
      ...(boundBranch !== undefined ? { boundBranch } : {}),
      updatedAt: now,
    };
    const saved = await updateTaskRecord(env, target, null, patch);
    decisionFields = await afterApprovalDecision(env, saved, { reply, kind, deps: decisionDeps });
    return saved;
  };

  const emitResolved = async (decisionValue, branch, commands, tool) => {
    await emitThreadEvents(env, task, [{ type: "tool.approval.resolved", data: { turnId, actionId: pendingAction.actionId, toolCallId: pendingAction.knownParams?.toolCallId || null, decision: decisionValue, branch: branch || null, commands: commands || [], tool: tool || "workspace_exec" } }]).catch(() => {});
  };

  if (decision === "reject") {
    const toolLabel = pendingAction.knownParams?.toolName ? humanToolLabel(pendingAction.knownParams.toolName) : (pendingAction.knownParams?.commands || []).join(" && ") || pendingAction.knownParams?.command || "操作";
    const rejectCallIds = pendingAction.knownParams?.toolCallIds?.length ? pendingAction.knownParams.toolCallIds : [pendingAction.knownParams?.toolCallId || null];
    await emitThreadEvents(env, task, rejectCallIds.map((id) => (
      { type: "tool.approval.rejected", data: { actionId: pendingAction.actionId, toolCallId: id, tool: pendingAction.knownParams?.toolName || "workspace_exec", commands: pendingAction.knownParams?.commands || [] } }
    )));
    const reply = "已拒绝执行「" + toolLabel + "」，未对仓库或 PR 做任何修改。";
    const resolvedCard = resolveApprovalCard(baseCard, "rejected");
    const saved = await persistDecision({ reply, kind: "chat", pendingAction: null, decision: "rejected" });
    await emitResolved("rejected", pendingAction.knownParams?.branch || task.branch || task.boundBranch || null, pendingAction.knownParams?.commands || [], pendingAction.knownParams?.toolName);
    return json({
      kind: "chat",
      ok: true,
      decision: "reject",
      reply,
      approvalCard: resolvedCard,
      pendingAction: null,
      pendingActionCleared: true,
      ...decisionFields,
      threadId: saved.taskId,
      repo: saved.repo,
      task: saved,
      hasEvents: true,
    });
  }

  if (!authorize(user, "task:advance", r.resource).allowed) {
    return json({ error: "policy_denied", message: "当前账号没有推进该操作的权限。" }, 403);
  }

  // Provider construction must never kill an approval: the zero-model
  // card exists precisely for when providers are down/misconfigured,
  // and explicit write batches need no model at all.
  let provider = options.provider || null;
  if (!provider && (env?.AI_API_KEY || env?.GROQ_API_KEY || env?.GEMINI_API_KEY || env?.OPENAI_API_KEY)) {
    try {
      provider = getProvider(env, {
        preferredProvider: task.preferredProvider || undefined,
        preferredModel: task.preferredModel || undefined,
        providerOrder: Array.isArray(task.providerOrder) ? task.providerOrder : undefined,
        taskMode: true,
      });
    } catch { provider = null; }
  }
  if (provider && !decisionDeps.provider) decisionDeps.provider = provider;

  if (pendingAction.actionType === "mcp_write_approval") {
    // Invariant 3: MCP writes are approval-bound too. Legacy cards
    // without a binding still execute (issued before this gate); bound
    // cards re-verify tool/branch/content hash before execution.
    const boundBinding = pendingAction.knownParams?.approvalBinding || baseCard?.approvalBinding;
    if (boundBinding) {
      const kp = pendingAction.knownParams || {};
      const check = await verifyApprovalBinding(boundBinding, {
        commands: [kp.toolName || "", kp.branch || ""], fileWrites: mcpCardWrites(kp.args || {}),
      });
      if (!check.ok) {
        const reply = "批准的内容和现在要执行的不一致（" + check.reasons.join("；") + "），整批已拒绝、没有执行。请重新发起，核对新审批卡后再批准。";
        const saved = await persistDecision({ reply, kind: "chat", pendingAction: null, decision: "void" });
        await emitResolved("void", kp.branch || task.branch || null, [], kp.toolName);
        return json({ kind: "chat", ok: false, execStatus: 409, decision: "approve", reply, approvalCard: resolveApprovalCard(baseCard, "void"), pendingAction: null, pendingActionCleared: true, ...decisionFields, threadId: saved.taskId, repo: saved.repo, task: saved, hasEvents: false });
      }
    }
    const mcpRes = await executeApprovedMcpWrite({
      env,
      user,
      repo: r.repo,
      task,
      conversationThread: task,
      pendingAction,
      provider,
      boundPayload: { approvalCard: resolveApprovalCard(baseCard, "approved"), decision: "approve" },
      persist: persistDecision,
      callTool: options.callTool,
      deferReport: willResumeAfterApproval(task, null),
    });
    await emitResolved("approved", pendingAction.knownParams?.branch || task.branch || null, [], pendingAction.knownParams?.toolName);
    const mcpBody = await mcpRes.clone().json().catch(() => ({}));
    return json({ ...mcpBody, ...decisionFields }, mcpRes.status);
  }

  if (pendingAction.actionType === "command_confirmation") {
    const commands = (Array.isArray(pendingAction.knownParams?.commands) && pendingAction.knownParams.commands.length
      ? pendingAction.knownParams.commands
      : [pendingAction.knownParams?.command || ""]).map((c) => String(c)).filter(Boolean);
    let patchBlobSha = pendingAction.knownParams?.patchBlobSha || null;
    const fileWrites = pendingAction.knownParams?.fileWrites?.length ? pendingAction.knownParams.fileWrites : null;
    const source = pendingAction.knownParams?.source || null;
    const timeoutMs = pendingAction.knownParams?.timeoutMs ?? null;
    const toolCallId = pendingAction.knownParams?.toolCallId || null;
    const toolCallIds = pendingAction.knownParams?.toolCallIds?.length ? pendingAction.knownParams.toolCallIds : [toolCallId].filter(Boolean);
    // The branch shown on the card is the branch that executes:
    // knownParams.branch was resolved when the card was built (bound
    // branch or auto code/task-<id>); legacy pending actions without one
    // resolve the same way here. Never main, never ask the user.
    const branch = resolveWriteBranch({ boundBranch: pendingAction.knownParams?.branch || task.branch || task.boundBranch, taskId: task.taskId });
    const bindingCheck = await verifyApprovalBinding(pendingAction.knownParams?.approvalBinding || baseCard?.approvalBinding, {
      commands, fileWrites: fileWrites || [], patchBlobSha: patchBlobSha || "",
    });
    if (!bindingCheck.ok) {
      const reply = "批准的内容和现在要执行的不一致（" + bindingCheck.reasons.join("；") + "），整批已拒绝、没有执行任何命令。请重新发起写批，核对新审批卡后再批准。";
      const saved = await persistDecision({ reply, kind: "chat", pendingAction: null, decision: "void" });
      await emitResolved("void", branch, commands);
      return json({ kind: "chat", ok: false, execStatus: 409, decision: "approve", reply, approvalCard: resolveApprovalCard(baseCard, "void"), pendingAction: null, pendingActionCleared: true, ...decisionFields, threadId: saved.taskId, repo: saved.repo, task: saved, hasEvents: false });
    }
    const startedMs = Date.now();
    await emitThreadEvents(env, task, toolCallIds.flatMap((id) => [
      { type: "tool.approval.approved", data: { actionId: pendingAction.actionId, toolCallId: id, tool: "workspace_exec", commands, branch, ...(patchBlobSha ? { patch_blob_sha: patchBlobSha } : {}) } },
      { type: "tool.call.started", data: { toolCallId: id, tool: "workspace_exec", commands, branch, ...(patchBlobSha ? { patch_blob_sha: patchBlobSha } : {}) } },
    ]));
    const execResult = await executeConfirmedCommand({
      env, user, repo: r.repo, task, commands, patchBlobSha, fileWrites, source, callTool: options.callTool, timeoutMs, toolCallId, branch, provider, principal: actor(user),
      executeWorkspace: options.executeWorkspace, deferReport: willResumeAfterApproval(task, null),
      ...(options.ensureWriteBranch ? { ensureWriteBranchImpl: options.ensureWriteBranch } : {}),
    });
    patchBlobSha = execResult.patchBlobSha || patchBlobSha;
    const exec = execResult.execution;
    const outputLines = exec && Array.isArray(exec.logs)
      ? exec.logs.flatMap((line) => redactAllSecrets(String(line), env).split(/\r?\n/)).filter((l) => l.length > 0).slice(-200)
      : [];
    const refreshed = await getTaskRecord(env, user.userId, r.repo, task.taskId).catch(() => task);
    // Blocked before anything executed (branch prep / blob upload /
    // batch validation): keep the same pendingAction so the card can
    // be retried instead of dying on a transient failure.
    const retryable = Boolean(execResult.retryable);
    const saved = await persistDecision({ reply: execResult.reply, kind: execResult.kind || "chat", thread: refreshed, pendingAction: retryable ? pendingAction : null, ...(exec?.ok ? { boundBranch: branch } : {}),
      execution: { ok: execResult.status < 400, toolName: "workspace_exec", branch, afterSha: exec?.after_sha || null, changedPaths: exec?.changed_paths?.length ? exec.changed_paths : (fileWrites || []).map((w) => w.path).filter(Boolean),
        result: { ok: execResult.status < 400, decision: "approved", branch, after_sha: exec?.after_sha || null, before_sha: exec?.before_sha || null, changed_paths: exec?.changed_paths?.length ? exec.changed_paths : (fileWrites || []).map((w) => w.path).filter(Boolean), verified: exec?.verified === true, verification: exec?.verification || "", commands, output: outputLines.join("\n").slice(0, 4000), message: execResult.reply } } });
    {
      const callId = exec?.tool_call_id || toolCallId || ("cmd-" + crypto.randomUUID().slice(0, 8));
      await appendTaskEvents(env, saved, [
        ...(exec ? commands.map((cmd, index) => ({ type: "command.started", data: { toolCallId: callId, index, command: cmd } })) : []),
        ...(outputLines.length ? [{ type: "output", data: { toolCallId: callId, index: 0, stream: "stdout", lines: outputLines } }] : []),
        ...(exec ? commands.map((cmd, index) => ({ type: "command.finished", data: { toolCallId: callId, index, command: cmd, exitCode: exec.ok ? 0 : 1 } })) : []),
        ...toolCallIds.map((id) => ({ type: "tool.call.finished", data: { toolCallId: id, tool: "workspace_exec", ok: execResult.status < 400, commands, branch, ...(exec?.after_sha ? { after_sha: exec.after_sha } : {}), ...(patchBlobSha ? { patch_blob_sha: patchBlobSha } : {}), durationMs: exec?.duration_ms ?? (Date.now() - startedMs), ...(Number.isFinite(exec?.dispatch_ms) ? { dispatch_ms: exec.dispatch_ms } : {}), ...(Number.isFinite(exec?.runner_ms) ? { runner_ms: exec.runner_ms } : {}), ...(Number.isFinite(exec?.return_ms) ? { return_ms: exec.return_ms } : {}), ...(execResult.status >= 400 ? { error: String(execResult.reply || "exec_failed").slice(0, 240) } : { result: outputLines.join("\n").slice(0, 500) || "完成" }) } })),
      ]).catch(() => {});
    }
    if (!retryable) await emitResolved("approved", branch, commands);
    // The decision is consumed and the outcome persisted: HTTP 200
    // with ok/execStatus in the body. A non-2xx here made the
    // frontend throw away the human reply (silent click bug).
    return json({
      kind: execResult.kind || "chat",
      ok: execResult.status < 400,
      execStatus: execResult.status || 200,
      retryable,
      decision: "approve",
      reply: execResult.reply,
      approvalCard: retryable ? baseCard : resolveApprovalCard(baseCard, "approved"),
      pendingAction: retryable ? pendingAction : null,
      pendingActionCleared: !retryable,
      ...decisionFields,
      ...(exec ? { commandExecution: { status: exec.status, runId: exec.run_id, runUrl: exec.run_url, branch, afterSha: exec.after_sha || null, ...(patchBlobSha ? { patchBlobSha } : {}), changedPaths: exec.changed_paths || [], output: outputLines.join("\n") } } : {}),
      threadId: saved.taskId,
      repo: saved.repo,
      task: saved,
      hasEvents: Boolean(exec),
    });
  }

  return json({ error: "unsupported_approval_action", message: "当前待办类型不支持卡片审批。" }, 400);
}

// POST /api/tasks/:id/chat-turn/retry — resume a failed chatTurn from
// its failed step (segment 2). Completed tool calls never re-run;
// the chat alarm advances the re-queued turn and the frontend waiter
// collects chat.turn.finished for the same turnId.
export async function retryTaskChatTurn(id, request, url, env, user, options = {}) {
  const r = await owned(id, url, env, user, "task:advance");
  if (r.error) return r.error;
  if (!authorize(user, "audit:append", r.resource).allowed) {
    return json({ error: "policy_denied", message: "当前账号没有记录任务操作的权限，任务未被修改。" }, 403);
  }
  const body = await readJson(request).catch(() => ({}));
  const result = await retryChatTurn(env, r.task, {
    turnId: body?.turnId || null,
    deps: { provider: options.provider, listSpecs: options.listSpecs, callTool: options.callTool, executeWorkspace: options.executeWorkspace, runnerDispatch: options.runnerDispatch },
  });
  if (!result.ok) {
    return json({ error: result.error, message: result.error === "task_cancelled" ? "任务已停止，这一轮不能重试；发新消息就能开始下一轮。" : "这一轮不在失败状态，没有可重试的失败步。", task: result.task }, 409);
  }
  return json({ kind: "queued_task", threadId: id, taskId: id, turnId: result.chatTurn.turnId, chatTurnState: result.chatTurn.state, task: result.task, repo: r.repo }, 202);
}
