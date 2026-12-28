// Approved execution on the chat alarm lane.
//
// A decision only records the decision: the pending action moves into
// chatTurn.approvedExecution, the turn goes back to executing and the
// chat alarm is scheduled. The HTTP response returns at that point, so
// the card collapses immediately instead of after the whole batch.
// The alarm step below reuses the exact same execution functions the
// synchronous path used (executeConfirmedCommand /
// executeApprovedMcpWrite), re-verifies the approval binding at
// execution time, and emits one event line:
// approved -> started -> finished -> resolved -> chat.turn.finished.
import { getProvider } from "../providers/index.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { appendTaskEvents, getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { actor } from "./principal.mjs";
import { executeConfirmedCommand } from "./command-execution.mjs";
import { executeApprovedMcpWrite } from "./tool-loop-write.mjs";
import { emitThreadEvents } from "./tool-loop-helpers.mjs";
import { resolveWriteBranch } from "./branch-fallback.mjs";
import { verifyApprovalBinding } from "./approval-binding.mjs";
import { resolveApprovalCard } from "./approval-card.mjs";
import { mcpCardWrites } from "./write-batch.mjs";
import { parseExplicitExecIntent } from "./explicit-exec-intent.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs";
import { approvalFileInfo, buildFailureReport, humanToolLabel } from "./write-report.mjs";
import { foldBudgetSegment, openBudgetSegment } from "./task-budget.mjs";
import { decideTurnTiming, finishTurnTiming, flatTimingFields, normalizeTurnTiming, parkTurnTiming } from "./turn-timing.mjs";

// Explicit template turns (server-synthesized write batch, zero model
// calls) report deterministically after approval; model turns resume
// into a report round.
export function isExplicitTemplateTurn(chatTurn) {
  return Boolean(chatTurn && parseExplicitExecIntent(chatTurn.explicitMessage || chatTurn.message));
}
export function awaitingCallIds(chatTurn, outcome = {}) {
  const wanted = (outcome.toolCallIds?.length ? outcome.toolCallIds : [outcome.toolCallId].filter(Boolean)).map(String);
  const awaiting = (chatTurn?.executedCalls || []).filter((c) => c.awaitingApproval);
  const matched = wanted.length ? awaiting.filter((c) => wanted.includes(String(c.toolCallId))) : awaiting;
  return (matched.length ? matched : awaiting).map((c) => String(c.toolCallId)).filter(Boolean);
}
// True when settling this decision resumes the model loop for a
// report round instead of ending the turn with the server reply.
export function willResumeAfterApproval(task, pendingAction = null) {
  const chatTurn = task?.chatTurn;
  if (!chatTurn || pendingAction) return false;
  if (!["awaiting_approval", "executing"].includes(chatTurn.state)) return false;
  return Boolean(chatTurn.messages?.length && !isExplicitTemplateTurn(chatTurn)
    && awaitingCallIds(chatTurn).length);
}

export function approvalEventData(task, pendingAction, extra = {}) {
  const kp = pendingAction?.knownParams || {};
  const { filePaths, action } = approvalFileInfo(pendingAction);
  return {
    turnId: task?.chatTurn?.turnId || task?.lastTurnId || kp.turnId || null,
    actionId: pendingAction?.actionId || null,
    toolCallId: kp.toolCallId || kp.toolCallIds?.[0] || null,
    tool: kp.toolName || "workspace_exec",
    branch: kp.branch || task?.branch || task?.boundBranch || null,
    commands: Array.isArray(kp.commands) ? kp.commands : [],
    filePaths, action,
    ...flatTimingFields(task?.chatTurn),
    ...extra,
  };
}
export async function emitApprovalResolved(env, task, pendingAction, decision, extra = {}) {
  await emitThreadEvents(env, task, [{
    type: "tool.approval.resolved",
    data: approvalEventData(task, pendingAction, { decision, ...extra }),
  }]).catch(() => {});
}

// Decision consumed the parked turn. The execution outcome lands as
// tool message(s) answering the awaiting call(s); then either the
// turn resumes (executing -> chat alarm -> report round) or it settles
// done with the deterministic server reply. A retryable keep-card
// outcome parks again untouched. Timing settles here for terminal
// turns; resumed turns keep the work clock running through the report.
export function chatTurnDecisionPatch(task, outcome = {}) {
  const chatTurn = task?.chatTurn;
  if (!chatTurn || !["awaiting_approval", "executing"].includes(chatTurn.state)) return {};
  const { decision = "approved", reply = null, pendingAction = null, ok = decision === "approved" } = outcome;
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  if (pendingAction) {
    return { chatTurn: { ...chatTurn, state: "awaiting_approval", reply: null, pendingAction, approvedExecution: null,
      ...foldBudgetSegment(chatTurn, nowMs), awaitingSince: now, timing: parkTurnTiming(chatTurn, nowMs),
      leaseId: null, leaseUntil: null, updatedAt: now } };
  }
  const callIds = awaitingCallIds(chatTurn, outcome);
  const toolName = outcome.toolName || (chatTurn.executedCalls || []).find((c) => callIds.includes(String(c.toolCallId)))?.tool || "workspace_exec";
  const result = outcome.result || {
    ok, decision, ...(outcome.branch ? { branch: outcome.branch } : {}),
    ...(outcome.afterSha ? { after_sha: outcome.afterSha } : {}),
    ...(outcome.changedPaths?.length ? { changed_paths: outcome.changedPaths } : {}),
    ...(decision !== "approved" ? { rejected: decision === "rejected", error: decision === "rejected" ? "approval_rejected" : "approval_void" } : {}),
    message: reply || "",
  };
  const messages = [...(chatTurn.messages || [])];
  for (const id of callIds) {
    if (!messages.some((m) => m.role === "tool" && String(m.tool_call_id) === id)) {
      messages.push({ role: "tool", tool_call_id: id, name: toolName, content: JSON.stringify(result) });
    }
  }
  const executedCalls = (chatTurn.executedCalls || []).map((c) => callIds.includes(String(c.toolCallId))
    ? { ...c, awaitingApproval: false, ok, decision, ...(ok ? { result: String(reply || "").slice(0, 500) } : { error: result.error || "approval_not_executed" }) }
    : c);
  const resume = willResumeAfterApproval(task, null);
  const step = {
    round: Math.max(0, (chatTurn.round || 1) - 1), state: "executing", model: chatTurn.modelUsed || null,
    toolCalls: callIds.map((id) => ({ id, name: toolName, arguments: null })),
    result: String(reply || "").slice(0, 2000), durationMs: 0, at: now,
  };
  return {
    chatTurn: {
      ...chatTurn, state: resume ? "executing" : "done", messages, executedCalls,
      steps: [...(chatTurn.steps || []), step],
      reply: resume ? null : (reply ?? chatTurn.reply), error: null, failedStep: null,
      ...(resume ? openBudgetSegment(chatTurn, nowMs) : foldBudgetSegment(chatTurn, nowMs)),
      awaitingSince: null,
      timing: resume ? normalizeTurnTiming(chatTurn, nowMs) : finishTurnTiming(chatTurn, nowMs),
      attempt: 0, stepAttempts: 0, retryAt: null,
      pendingAction: null, approvedExecution: null, leaseId: null, leaseUntil: null, updatedAt: now,
    },
  };
}

// Queue one approved batch for the chat alarm. Returns the record
// patch; the caller persists it, emits tool.approval.approved and
// schedules the alarm, then answers immediately.
export function queueApprovedExecutionPatch(task, { pendingAction, user = null, nowMs = Date.now() } = {}) {
  const now = new Date(nowMs).toISOString();
  const existing = task?.chatTurn && ["awaiting_approval", "executing"].includes(task.chatTurn.state)
    ? task.chatTurn : null;
  const turnId = existing?.turnId || task?.lastTurnId || pendingAction?.knownParams?.turnId || crypto.randomUUID();
  const base = existing || {
    turnId, state: "awaiting_approval", mode: "task", resultKindBase: "chat", round: 1, steps: [],
    message: task?.instruction || "", explicitMessage: null, historyMsgs: [], continuityBlock: "",
    boundBranch: task?.branch || task?.boundBranch || null, boundPayload: {}, turnMeta: {},
    preferredProvider: task?.preferredProvider || "", preferredModel: task?.preferredModel || "",
    providerOrder: Array.isArray(task?.providerOrder) ? task.providerOrder : null,
    rotateKeysOn429: true, attachments: [],
    user: user ? { userId: user.userId, actorId: user.actorId || user.userId, actorType: user.actorType || "user", authnMethod: user.authnMethod || "cloudflare-access" } : null,
    messages: [], executedCalls: [], generatedFiles: [], narration: null, turnStartSeq: null,
    startedAt: task?.createdAt || now, reply: null, error: null, modelUsed: null,
    attempt: 0, maxModelAttempts: 8, stepAttempts: 0, maxStepRetries: 3,
    budgetActiveMs: 0, budgetSegmentStartedAt: null, budgetBaseRound: 0, budgetBaseToolCalls: 0,
    awaitingSince: now, failedStep: null, retryAt: null, retryRequestedAt: null,
  };
  return {
    pendingAction: null,
    lastTurnId: turnId,
    chatTurn: {
      ...base, state: "executing", pendingAction: null,
      approvedExecution: {
        actionId: pendingAction?.actionId || null,
        pendingAction,
        decidedAt: now,
        user: user ? { userId: user.userId, actorId: user.actorId || user.userId, actorType: user.actorType || "user", authnMethod: user.authnMethod || "cloudflare-access" } : base.user || null,
      },
      ...openBudgetSegment(base, nowMs), awaitingSince: null,
      timing: decideTurnTiming(base, nowMs),
      leaseId: null, leaseUntil: null, updatedAt: now,
    },
    updatedAt: now,
  };
}

function providerForExecution(env, task, deps) {
  if (deps.provider) return deps.provider;
  if (!(env?.AI_API_KEY || env?.GROQ_API_KEY || env?.GEMINI_API_KEY || env?.OPENAI_API_KEY)) return null;
  try {
    return getProvider(env, {
      preferredProvider: task?.preferredProvider || undefined,
      preferredModel: task?.preferredModel || undefined,
      providerOrder: Array.isArray(task?.providerOrder) ? task.providerOrder : undefined,
      taskMode: true,
    });
  } catch { return null; }
}

async function settleExecution(env, task, pendingAction, { reply, kind = "chat", ok, toolName, branch, afterSha, changedPaths, result, boundPr, boundBranch }) {
  const resume = willResumeAfterApproval(task, null);
  const now = new Date().toISOString();
  const turnId = task.chatTurn?.turnId || task.lastTurnId || null;
  const messages = resume ? (task.messages || [])
    : upsertTurnMessage(task.messages || [], { role: "assistant", content: reply, kind, ...(turnId ? { turnId } : {}), deliveryState: "synced", at: now });
  const saved = await updateTaskRecord(env, task, null, {
    messages, pendingAction: null,
    ...chatTurnDecisionPatch(task, {
      decision: "approved", reply, ok, toolName,
      toolCallIds: pendingAction?.knownParams?.toolCallIds || [pendingAction?.knownParams?.toolCallId].filter(Boolean),
      branch: branch || null, afterSha: afterSha || null, changedPaths: changedPaths || [],
      ...(result ? { result } : {}),
    }),
    ...(boundPr !== undefined ? { boundPr } : {}),
    ...(boundBranch !== undefined ? { boundBranch } : {}),
    updatedAt: now,
  });
  await emitApprovalResolved(env, saved, pendingAction, "approved", { branch: branch || null });
  return { outcome: resume ? "approved_execution_resume" : "approved_execution_done", task: saved, reply, kind, pendingAction: null };
}

async function voidExecution(env, task, pendingAction, reply) {
  const resume = willResumeAfterApproval(task, null);
  const now = new Date().toISOString();
  const turnId = task.chatTurn?.turnId || task.lastTurnId || null;
  const messages = resume ? (task.messages || [])
    : upsertTurnMessage(task.messages || [], { role: "assistant", content: reply, kind: "chat", ...(turnId ? { turnId } : {}), deliveryState: "synced", at: now });
  const saved = await updateTaskRecord(env, task, null, {
    messages, pendingAction: null,
    ...chatTurnDecisionPatch(task, {
      decision: "void", reply, ok: false,
      toolName: pendingAction?.knownParams?.toolName || "workspace_exec",
      toolCallIds: pendingAction?.knownParams?.toolCallIds || [pendingAction?.knownParams?.toolCallId].filter(Boolean),
      branch: pendingAction?.knownParams?.branch || null,
    }),
    updatedAt: now,
  });
  await emitApprovalResolved(env, saved, pendingAction, "void");
  return { outcome: resume ? "approved_execution_resume" : "approved_execution_done", task: saved, reply, kind: "chat", pendingAction: null, voided: true };
}

const bindingVoidReply = (reasons) => buildFailureReport({
  what: "这次没有执行：你批准的内容和现在要执行的内容对不上（" + reasons.join("；") + "），所以整批停下了。",
  repoChanged: false,
  next: "重新发一次你的要求，我会出一张新的卡，你核对后再批准。",
});

// One alarm step for a queued approved batch. Returns null when the
// turn has no queued execution (ordinary model step instead).
export async function runApprovedExecutionStep(env, task, deps = {}) {
  const queued = task?.chatTurn?.approvedExecution;
  if (!queued?.pendingAction) return null;
  if (task.status === "CANCELLED" || task.chatTurn?.state === "cancelled") {
    return { outcome: "cancelled", task, reply: "任务已停止，这一轮没有继续执行。", kind: "chat", pendingAction: null };
  }
  const pendingAction = queued.pendingAction;
  const kp = pendingAction.knownParams || {};
  const repo = task.repo;
  const user = queued.user || task.chatTurn.user
    || { userId: task.userId, actorId: task.userId, actorType: "user", authnMethod: "cloudflare-access" };
  const provider = providerForExecution(env, task, deps);
  const resume = willResumeAfterApproval(task, null);
  const { filePaths } = approvalFileInfo(pendingAction);

  if (pendingAction.actionType === "mcp_write_approval") {
    const boundBinding = kp.approvalBinding || pendingAction.approvalCard?.approvalBinding;
    if (boundBinding) {
      const check = await verifyApprovalBinding(boundBinding, {
        commands: [kp.toolName || "", kp.branch || ""], fileWrites: mcpCardWrites(kp.args || {}),
      });
      if (!check.ok) return voidExecution(env, task, pendingAction, bindingVoidReply(check.reasons));
    }
    let captured = null;
    const res = await executeApprovedMcpWrite({
      env, user, repo, task, conversationThread: task, pendingAction, provider,
      boundPayload: { approvalCard: resolveApprovalCard(pendingAction.approvalCard || null, "approved"), decision: "approve" },
      persist: async (args) => { captured = args; return task; },
      callTool: deps.callTool, deferReport: resume, approvedAlreadyEmitted: true,
      ...(deps.ensureWriteBranch ? { ensureWriteBranchImpl: deps.ensureWriteBranch } : {}),
    });
    const body = await res.clone().json().catch(() => ({}));
    if (!captured) {
      // Access/policy refusal before any execution: settle as a plain
      // failure instead of leaving the turn executing forever.
      const reply = buildFailureReport({
        what: "这次没有执行：" + (body.message || "权限校验没有通过。"),
        repoChanged: false,
        next: "确认仓库授权没问题后，再发一次你的要求。",
      });
      await emitThreadEvents(env, task, [{
        type: "tool.call.finished",
        data: { toolCallId: kp.toolCallId || null, tool: kp.toolName || "workspace_exec", ok: false, changedPaths: filePaths, verified: false, error: body.error || "execution_refused" },
      }]).catch(() => {});
      return settleExecution(env, task, pendingAction, {
        reply, ok: false, toolName: kp.toolName, branch: kp.branch || null,
        changedPaths: filePaths, result: { ok: false, decision: "approved", tool: kp.toolName, error: body.error || "execution_refused", message: reply },
      });
    }
    const refreshedMcp = await getTaskRecord(env, user.userId, repo, task.taskId).catch(() => task);
    if (refreshedMcp?.status === "CANCELLED" || refreshedMcp?.chatTurn?.state === "cancelled") {
      return { outcome: "cancelled", task: refreshedMcp, reply: "任务已停止，这一轮没有继续执行。", kind: "chat", pendingAction: null };
    }
    const execution = captured.execution || {};
    const changedPaths = execution.changedPaths?.length ? execution.changedPaths : filePaths;
    return settleExecution(env, task, pendingAction, {
      reply: captured.reply, kind: captured.kind || "chat", ok: execution.ok === true,
      toolName: kp.toolName, branch: execution.branch || kp.branch || null,
      afterSha: execution.afterSha || null, changedPaths,
      result: execution.result || null, boundPr: captured.boundPr,
    });
  }

  if (pendingAction.actionType !== "command_confirmation") {
    return voidExecution(env, task, pendingAction, buildFailureReport({
      what: "这次没有执行：这张卡的类型我没法处理。",
      repoChanged: false,
      next: "重新发一次你的要求，我会重新出一张卡。",
    }));
  }

  const commands = (Array.isArray(kp.commands) && kp.commands.length ? kp.commands : [kp.command || ""])
    .map((c) => String(c)).filter(Boolean);
  const fileWrites = kp.fileWrites?.length ? kp.fileWrites : null;
  const toolCallId = kp.toolCallId || null;
  const toolCallIds = kp.toolCallIds?.length ? kp.toolCallIds : [toolCallId].filter(Boolean);
  const branch = resolveWriteBranch({ boundBranch: kp.branch || task.branch || task.boundBranch, taskId: task.taskId });
  const bindingCheck = await verifyApprovalBinding(kp.approvalBinding || pendingAction.approvalCard?.approvalBinding, {
    commands, fileWrites: fileWrites || [], patchBlobSha: kp.patchBlobSha || "",
  });
  if (!bindingCheck.ok) return voidExecution(env, task, pendingAction, bindingVoidReply(bindingCheck.reasons));

  const startedMs = Date.now();
  await emitThreadEvents(env, task, toolCallIds.map((id) => ({
    type: "tool.call.started",
    data: { toolCallId: id, tool: "workspace_exec", commands, branch, filePaths, ...(kp.patchBlobSha ? { patch_blob_sha: kp.patchBlobSha } : {}) },
  }))).catch(() => {});
  const execResult = await executeConfirmedCommand({
    env, user, repo, task, commands, patchBlobSha: kp.patchBlobSha || null, fileWrites,
    source: kp.source || null, callTool: deps.callTool, timeoutMs: kp.timeoutMs ?? null,
    toolCallId, branch, provider, principal: actor(user),
    executeWorkspace: deps.executeWorkspace, deferReport: resume,
    ...(deps.ensureWriteBranch ? { ensureWriteBranchImpl: deps.ensureWriteBranch } : {}),
  });
  const exec = execResult.execution;
  const patchBlobSha = execResult.patchBlobSha || kp.patchBlobSha || null;
  const outputLines = exec && Array.isArray(exec.logs)
    ? exec.logs.flatMap((line) => redactAllSecrets(String(line), env).split(/\r?\n/)).filter((l) => l.length > 0).slice(-200)
    : [];
  const changedPaths = exec?.changed_paths?.length ? exec.changed_paths : filePaths;
  const ok = execResult.status < 400;
  const refreshed = await getTaskRecord(env, user.userId, repo, task.taskId).catch(() => task);
  if (refreshed?.status === "CANCELLED" || refreshed?.chatTurn?.state === "cancelled") {
    return { outcome: "cancelled", task: refreshed, reply: "任务已停止，这一轮没有继续执行。", kind: "chat", pendingAction: null };
  }
  const current = refreshed?.chatTurn?.approvedExecution ? refreshed : task;
  {
    const callId = exec?.tool_call_id || toolCallId || ("cmd-" + crypto.randomUUID().slice(0, 8));
    await appendTaskEvents(env, current, [
      ...(exec ? commands.map((cmd, index) => ({ type: "command.started", data: { toolCallId: callId, index, command: cmd } })) : []),
      ...(outputLines.length ? [{ type: "output", data: { toolCallId: callId, index: 0, stream: "stdout", lines: outputLines } }] : []),
      ...(exec ? commands.map((cmd, index) => ({ type: "command.finished", data: { toolCallId: callId, index, command: cmd, exitCode: exec.ok ? 0 : 1 } })) : []),
      ...toolCallIds.map((id) => ({
        type: "tool.call.finished",
        data: {
          toolCallId: id, tool: "workspace_exec", ok, commands, branch, changedPaths,
          verified: exec?.verified === true,
          target: { repo, branch, path: changedPaths[0] || null },
          ...(exec?.after_sha ? { after_sha: exec.after_sha } : {}),
          ...(patchBlobSha ? { patch_blob_sha: patchBlobSha } : {}),
          durationMs: exec?.duration_ms ?? (Date.now() - startedMs),
          ...(Number.isFinite(exec?.dispatch_ms) ? { dispatch_ms: exec.dispatch_ms } : {}),
          ...(Number.isFinite(exec?.runner_ms) ? { runner_ms: exec.runner_ms } : {}),
          ...(Number.isFinite(exec?.return_ms) ? { return_ms: exec.return_ms } : {}),
          ...(ok ? { result: outputLines.join("\n").slice(0, 500) || "完成" } : { error: String(execResult.reply || "exec_failed").slice(0, 240) }),
        },
      })),
    ]).catch(() => {});
  }
  if (execResult.retryable) {
    // Blocked before anything executed: the same card comes back so
    // the user can approve again instead of losing the batch.
    const now = new Date().toISOString();
    const saved = await updateTaskRecord(env, current, null, {
      pendingAction,
      ...chatTurnDecisionPatch(current, { decision: "approved", reply: execResult.reply, pendingAction }),
      updatedAt: now,
    });
    await emitThreadEvents(env, saved, toolCallIds.map((id) => ({
      type: "tool.approval.requested",
      data: { toolCallId: id, tool: "workspace_exec", commands, branch, filePaths, approvalCard: pendingAction.approvalCard || null },
    }))).catch(() => {});
    return {
      outcome: "approved_execution_retryable", task: saved, reply: execResult.reply,
      kind: execResult.kind || "chat", pendingAction, approvalCard: pendingAction.approvalCard || null,
    };
  }
  const settled = await settleExecution(env, current, pendingAction, {
    reply: execResult.reply, kind: execResult.kind || "chat", ok, toolName: "workspace_exec",
    branch, afterSha: exec?.after_sha || null, changedPaths,
    result: {
      ok, decision: "approved", branch, after_sha: exec?.after_sha || null,
      before_sha: exec?.before_sha || null, changed_paths: changedPaths,
      verified: exec?.verified === true, verification: exec?.verification || "",
      commands, output: outputLines.join("\n").slice(0, 4000), message: execResult.reply,
    },
    ...(exec?.ok ? { boundBranch: branch } : {}),
  });
  return {
    ...settled,
    commandExecution: exec ? {
      status: exec.status, runId: exec.run_id, runUrl: exec.run_url, branch,
      afterSha: exec.after_sha || null, changedPaths: exec.changed_paths || [], patchBlobSha,
      output: outputLines.join("\n"),
    } : null,
  };
}

export { humanToolLabel };
