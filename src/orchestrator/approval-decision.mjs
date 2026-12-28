import { updateTaskRecord } from "../workflow/task-store.mjs";
import { json, readJson } from "../shared/http.mjs";
import { authorize } from "./principal.mjs";
import { emitThreadEvents } from "./tool-loop-helpers.mjs";
import { owned } from "./tasks.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs";
import { verifyApprovalBinding } from "./approval-binding.mjs";
import { resolveApprovalCard } from "./approval-card.mjs";
import { mcpCardWrites } from "./write-batch.mjs";
import { buildFailureReport, rejectionReply } from "./write-report.mjs";
import { afterApprovalDecision, chatTurnDecisionPatch, retryChatTurn, willResumeAfterApproval } from "./chat-loop-runner.mjs";
import { approvalEventData, emitApprovalResolved, queueApprovedExecutionPatch } from "./approval-execution.mjs";

// A decision only records the decision. Approve queues the batch on
// the chat alarm lane and answers immediately, so the card collapses
// on this ack instead of after the whole execution; the alarm step
// runs the same execution functions and emits
// approved -> started -> finished -> resolved -> chat.turn.finished.
// Reject/void settle here, with resolved emitted before the finished
// event or the report-round schedule.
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
    return json({ error: "approval_void_task_stopped", message: "任务已停止，这张卡已经作废，这次批准没有执行任何操作。", pendingActionCleared: true, approvalCard: resolveApprovalCard(task.pendingAction?.approvalCard || null, "void") }, 409);
  }
  const pendingAction = task.pendingAction;
  // Terminal card state is a server fact the client collapses on:
  // a stale/duplicate click gets pendingActionCleared + the resolved
  // card shape, never a bare error that leaves the card expanded.
  if (!pendingAction || pendingAction.status !== "pending") {
    return json({ error: "no_pending_approval", message: "这张卡已经处理完了，没有重复执行；结果在对话里，刷新后也保持一致。", pendingAction: null, pendingActionCleared: true, approvalCard: resolveApprovalCard(task.pendingAction?.approvalCard || task.chatTurn?.pendingAction?.approvalCard || null, "void") }, 409);
  }
  if (body.actionId && String(body.actionId) !== String(pendingAction.actionId || "")) {
    return json({ error: "approval_action_mismatch", message: "这张卡已经过期或被新的待办取代，这次没有执行；请看对话里最新的一张卡。", pendingActionCleared: false, approvalCard: resolveApprovalCard(pendingAction.approvalCard || null, "void") }, 409);
  }
  const baseCard = pendingAction.approvalCard || null;
  const turnId = task.chatTurn?.turnId || task.lastTurnId || pendingAction.knownParams?.turnId || null;
  const decisionDeps = { provider: options.provider, listSpecs: options.listSpecs, callTool: options.callTool, executeWorkspace: options.executeWorkspace, runnerDispatch: options.runnerDispatch, ensureWriteBranch: options.ensureWriteBranch };
  let decisionFields = {};

  // Reject/void settle: persist, emit resolved, then finished/report.
  const persistDecision = async ({ reply, decision: decisionValue }) => {
    const now = new Date().toISOString();
    const resume = willResumeAfterApproval(task, null);
    const messages = resume ? (task.messages || [])
      : upsertTurnMessage(task.messages || [], { role: "assistant", content: reply, kind: "chat", ...(turnId ? { turnId } : {}), deliveryState: "synced", at: now });
    const saved = await updateTaskRecord(env, task, null, {
      messages, pendingAction: null,
      ...chatTurnDecisionPatch(task, {
        decision: decisionValue, reply, pendingAction: null, ok: false,
        toolName: pendingAction.knownParams?.toolName || "workspace_exec",
        toolCallIds: pendingAction.knownParams?.toolCallIds || [pendingAction.knownParams?.toolCallId].filter(Boolean),
        branch: pendingAction.knownParams?.branch || null,
      }),
      updatedAt: now,
    });
    await emitApprovalResolved(env, saved, pendingAction, decisionValue);
    decisionFields = await afterApprovalDecision(env, saved, { reply, kind: "chat", deps: decisionDeps });
    return saved;
  };

  if (decision === "reject") {
    const rejectCallIds = pendingAction.knownParams?.toolCallIds?.length
      ? pendingAction.knownParams.toolCallIds : [pendingAction.knownParams?.toolCallId || null];
    await emitThreadEvents(env, task, rejectCallIds.map((callId) => (
      { type: "tool.approval.rejected", data: approvalEventData(task, pendingAction, { toolCallId: callId }) }
    )));
    const reply = rejectionReply();
    const saved = await persistDecision({ reply, decision: "rejected" });
    return json({
      kind: "chat", ok: true, decision: "reject", reply,
      approvalCard: resolveApprovalCard(baseCard, "rejected"),
      pendingAction: null, pendingActionCleared: true,
      ...decisionFields, threadId: saved.taskId, repo: saved.repo, task: saved, hasEvents: true,
    });
  }

  if (!authorize(user, "task:advance", r.resource).allowed) {
    return json({ error: "policy_denied", message: "当前账号没有推进该操作的权限。" }, 403);
  }
  if (!["mcp_write_approval", "command_confirmation"].includes(pendingAction.actionType)) {
    return json({ error: "unsupported_approval_action", message: "当前待办类型不支持卡片审批。" }, 400);
  }
  // Binding is checked before the ack and again at execution time in
  // the alarm step; a mismatch voids the whole batch, nothing runs.
  const kp = pendingAction.knownParams || {};
  const binding = kp.approvalBinding || baseCard?.approvalBinding;
  if (binding) {
    const check = pendingAction.actionType === "mcp_write_approval"
      ? await verifyApprovalBinding(binding, { commands: [kp.toolName || "", kp.branch || ""], fileWrites: mcpCardWrites(kp.args || {}) })
      : await verifyApprovalBinding(binding, {
          commands: (Array.isArray(kp.commands) && kp.commands.length ? kp.commands : [kp.command || ""]).map(String).filter(Boolean),
          fileWrites: kp.fileWrites || [], patchBlobSha: kp.patchBlobSha || "",
        });
    if (!check.ok) {
      const reply = buildFailureReport({
        what: "这次没有执行：你批准的内容和现在要执行的内容对不上（" + check.reasons.join("；") + "），所以整批停下了。",
        repoChanged: false,
        next: "重新发一次你的要求，我会出一张新的卡，你核对后再批准。",
      });
      const saved = await persistDecision({ reply, decision: "void" });
      return json({ kind: "chat", ok: false, execStatus: 409, decision: "approve", reply, approvalCard: resolveApprovalCard(baseCard, "void"), pendingAction: null, pendingActionCleared: true, ...decisionFields, threadId: saved.taskId, repo: saved.repo, task: saved, hasEvents: true });
    }
  }
  // Queue execution on the chat alarm lane and ack now. A legacy
  // assistant copy of the card summary is removed so the card text
  // never lives on as message body.
  const queuePatch = queueApprovedExecutionPatch(task, { pendingAction, user });
  const messages = (task.messages || []).filter((m) => !(
    m?.role === "assistant" && turnId && m.turnId === turnId && baseCard?.summary && m.content === baseCard.summary
  ));
  const saved = await updateTaskRecord(env, task, null, { ...queuePatch, messages });
  const callIds = kp.toolCallIds?.length ? kp.toolCallIds : [kp.toolCallId].filter(Boolean);
  await emitThreadEvents(env, saved, (callIds.length ? callIds : [null]).map((callId) => ({
    type: "tool.approval.approved",
    data: approvalEventData(saved, pendingAction, { toolCallId: callId }),
  }))).catch(() => {});
  decisionFields = await afterApprovalDecision(env, saved, { reply: "", kind: "chat", deps: decisionDeps });
  return json({
    kind: "queued_task", ok: true, decision: "approve", reply: "",
    approvalCard: resolveApprovalCard(baseCard, "approved"),
    pendingAction: null, pendingActionCleared: true,
    ...decisionFields, resumed: true, chatTurnState: "executing",
    threadId: saved.taskId, repo: saved.repo, task: saved, hasEvents: true,
  }, 202);
}

// POST /api/tasks/:id/chat-turn/retry — resume a failed chatTurn from
// its failed step. Completed tool calls never re-run; the chat alarm
// advances the re-queued turn and the frontend waiter collects
// chat.turn.finished for the same turnId.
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
