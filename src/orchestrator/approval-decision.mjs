import { getProvider } from "../providers/index.mjs";
import { appendTaskEvents, getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { json, readJson } from "../shared/http.mjs";
import { actor, authorize } from "./principal.mjs";
import { executeConfirmedCommand } from "./command-execution.mjs";
import { executeApprovedMcpWrite, emitThreadEvents } from "./tool-loop.mjs";
import { owned } from "./tasks.mjs";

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
  const pendingAction = task.pendingAction;
  if (!pendingAction || pendingAction.status !== "pending") {
    return json({ error: "no_pending_approval", message: "当前没有等待批准的操作。" }, 409);
  }
  if (body.actionId && String(body.actionId) !== String(pendingAction.actionId || "")) {
    return json({ error: "approval_action_mismatch", message: "审批卡片已过期或与当前待办不匹配，请刷新对话后重试。" }, 409);
  }
  const baseCard = pendingAction.approvalCard || null;
  const persistDecision = async ({ reply, kind = "chat", thread, modelUsed = null, pendingAction: nextPending = null, boundPr }) => {
    const now = new Date().toISOString();
    const target = thread || task;
    const messages = [...(Array.isArray(target.messages) ? target.messages : []), { role: "assistant", content: reply, kind, modelUsed, at: now }];
    const patch = {
      messages,
      pendingAction: nextPending,
      ...(boundPr !== undefined ? { boundPr } : {}),
      updatedAt: now,
    };
    return updateTaskRecord(env, target, null, patch);
  };

  if (decision === "reject") {
    const toolLabel = pendingAction.knownParams?.toolName || pendingAction.knownParams?.command || "操作";
    await emitThreadEvents(env, task, [
      { type: "tool.approval.rejected", data: { actionId: pendingAction.actionId, tool: toolLabel } },
    ]);
    const reply = "已拒绝执行「" + toolLabel + "」，未对仓库或 PR 做任何修改。";
    const resolvedCard = baseCard ? { ...baseCard, status: "rejected", resolvedAt: new Date().toISOString() } : null;
    const saved = await persistDecision({ reply, kind: "chat", pendingAction: null });
    return json({
      kind: "chat",
      ok: true,
      decision: "reject",
      reply,
      approvalCard: resolvedCard,
      pendingAction: null,
      pendingActionCleared: true,
      threadId: saved.taskId,
      repo: saved.repo,
      task: saved,
      hasEvents: true,
    });
  }

  if (!authorize(user, "task:advance", r.resource).allowed) {
    return json({ error: "policy_denied", message: "当前账号没有推进该操作的权限。" }, 403);
  }

  const provider = options.provider || (env?.AI_API_KEY || env?.GROQ_API_KEY || env?.GEMINI_API_KEY || env?.OPENAI_API_KEY
    ? getProvider(env, {
      preferredProvider: task.preferredProvider || undefined,
      preferredModel: task.preferredModel || undefined,
      providerOrder: Array.isArray(task.providerOrder) ? task.providerOrder : undefined,
    })
    : null);

  if (pendingAction.actionType === "mcp_write_approval") {
    return executeApprovedMcpWrite({
      env,
      user,
      repo: r.repo,
      task,
      conversationThread: task,
      pendingAction,
      provider,
      boundPayload: { approvalCard: baseCard ? { ...baseCard, status: "approved", resolvedAt: new Date().toISOString() } : null, decision: "approve" },
      persist: persistDecision,
      callTool: options.callTool,
    });
  }

  if (pendingAction.actionType === "command_confirmation") {
    const command = String(pendingAction.knownParams?.command || "").trim();
    const branch = pendingAction.knownParams?.branch || task.branch || task.boundBranch || null;
    await emitThreadEvents(env, task, [
      { type: "tool.approval.approved", data: { actionId: pendingAction.actionId, tool: "workspace_exec", command } },
    ]);
    const execResult = await executeConfirmedCommand({
      env, user, repo: r.repo, task, command, branch, provider, principal: actor(user),
    });
    const exec = execResult.execution;
    const outputLines = exec && Array.isArray(exec.logs)
      ? exec.logs.flatMap((line) => redactAllSecrets(String(line), env).split(/\r?\n/)).filter((l) => l.length > 0).slice(-200)
      : [];
    const refreshed = await getTaskRecord(env, user.userId, r.repo, task.taskId).catch(() => task);
    const saved = await persistDecision({ reply: execResult.reply, kind: execResult.kind || "chat", thread: refreshed, pendingAction: null });
    if (exec) {
      const callId = exec.tool_call_id || ("cmd-" + crypto.randomUUID().slice(0, 8));
      await appendTaskEvents(env, saved, [
        { type: "command.started", data: { toolCallId: callId, index: 0, command } },
        ...(outputLines.length ? [{ type: "output", data: { toolCallId: callId, index: 0, stream: "stdout", lines: outputLines } }] : []),
        { type: "command.finished", data: { toolCallId: callId, index: 0, exitCode: exec.ok ? 0 : 1 } },
      ]).catch(() => {});
    }
    return json({
      kind: execResult.kind || "chat",
      ok: execResult.status < 400,
      decision: "approve",
      reply: execResult.reply,
      approvalCard: baseCard ? { ...baseCard, status: "approved", resolvedAt: new Date().toISOString() } : null,
      pendingAction: null,
      pendingActionCleared: true,
      ...(exec ? { commandExecution: { status: exec.status, runId: exec.run_id, runUrl: exec.run_url, changedPaths: exec.changed_paths || [], output: outputLines.join("\n") } } : {}),
      threadId: saved.taskId,
      repo: saved.repo,
      task: saved,
      hasEvents: Boolean(exec),
    }, execResult.status || 200);
  }

  return json({ error: "unsupported_approval_action", message: "当前待办类型不支持卡片审批。" }, 400);
}
