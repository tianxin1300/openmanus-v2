// Persistent chat-turn loop: task turns enqueue a durable chatTurn advanced per DO chat-alarm step; HTTP only enqueues (202).
import { getProvider, isTaskLikeMessage } from "../providers/index.mjs";
import { appendTaskEvents, createTaskRecord, getTaskRecord, scheduleChatTurn, updateTaskRecord } from "../workflow/task-store.mjs";
import { isChatTurnActive, isChatTurnTerminal } from "../contracts/v1/task-state.mjs";
import { hasWriteBatchIntent, parseExplicitExecIntent } from "./explicit-exec-intent.mjs";
import { runChatToolLoop, emitThreadEvents } from "./tool-loop.mjs";
import { createDeltaQueue } from "./delta-queue.mjs";
import { humanizeToolError, isProviderError } from "./humanize-error.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs";
import { taskBudget, budgetUsage, budgetExceeded, budgetExceededReply, foldBudgetSegment, openBudgetSegment } from "./task-budget.mjs"; import { humanizeToolNamesInText } from "./write-report.mjs";
import { flatTimingFields, finishTurnTiming, newTurnTiming, normalizeTurnTiming, parkTurnTiming, reopenTurnTiming } from "./turn-timing.mjs";
import { chatTurnDecisionPatch, isExplicitTemplateTurn, runApprovedExecutionStep, willResumeAfterApproval } from "./approval-execution.mjs";
export { chatTurnDecisionPatch, isExplicitTemplateTurn, willResumeAfterApproval };

export { isChatTurnActive, isChatTurnTerminal };

// Task intent = the only turns that mount tools / enqueue (invariant
// 9). Everything else is ordinary synchronous streaming chat.
export function isTaskIntentMessage({ message = "", explicitMessage = null, boundBranch = null, boundPayload = {} } = {}) {
  const text = explicitMessage || message;
  return Boolean(parseExplicitExecIntent(text) || hasWriteBatchIntent(text) || isTaskLikeMessage(text)
    || (boundBranch && boundBranch !== "main") || boundPayload?.boundPr);
}
export function buildChatTurn({
  turnId, mode = "task", resultKindBase = "chat", user = null, message = "", explicitMessage = null,
  historyMsgs = [], continuityBlock = "", boundBranch = null, boundPayload = {}, turnMeta = {},
  preferredProvider = "", preferredModel = "", providerOrder = undefined, rotateKeysOn429 = true,
  attachments = [], state = "queued", startedAt = new Date().toISOString(),
  maxModelAttempts = 8, maxStepRetries = 3, env = null, budget = null,
} = {}) {
  return {
    turnId: turnId || null, state, mode, resultKindBase, round: 0, steps: [],
    message, explicitMessage, historyMsgs, continuityBlock, boundBranch, boundPayload, turnMeta,
    preferredProvider: preferredProvider || "", preferredModel: preferredModel || "",
    providerOrder: Array.isArray(providerOrder) ? providerOrder : null,
    rotateKeysOn429: rotateKeysOn429 !== false, attachments,
    user: user ? { userId: user.userId, actorId: user.actorId || user.userId, actorType: user.actorType || "user", authnMethod: user.authnMethod || "cloudflare-access" } : null,
    messages: [], executedCalls: [], generatedFiles: [], narration: null, turnStartSeq: null,
    startedAt, updatedAt: startedAt, reply: null, error: null, modelUsed: null, pendingAction: null, approvedExecution: null,
    timing: newTurnTiming(Date.parse(startedAt) || Date.now(), state),
    // Segment 2 budgets: model attempts per round (provider rotation
    // failures accumulate across manual retries) and automatic runner
    // step retries; failedStep is the durable resume point.
    attempt: 0, maxModelAttempts, stepAttempts: 0, maxStepRetries,
    // Segment 3 task budget: caps + active-time accounting. The
    // segment clock only runs outside awaiting_approval.
    budget: taskBudget(env || {}, budget), budgetActiveMs: 0,
    budgetSegmentStartedAt: ["done", "failed", "cancelled", "awaiting_approval"].includes(state) ? null : (Date.parse(startedAt) || Date.now()),
    budgetBaseRound: 0, budgetBaseToolCalls: 0, awaitingSince: null,
    failedStep: null, retryAt: null, retryRequestedAt: null,
    leaseId: null, leaseUntil: null,
  };
}

// In-process deps registry (same-isolate alarm reuse); cold isolate
// rebuilds provider from chatTurn prefs. Durable state never needs it.
const depsByEnv = new WeakMap();
export function registerChatLoopDeps(env, taskId, deps = {}) {
  if (!env || !taskId || !deps || !Object.values(deps).some(Boolean)) return;
  if (!depsByEnv.has(env)) depsByEnv.set(env, new Map());
  depsByEnv.get(env).set(taskId, deps);
}
function registeredDeps(env, taskId) {
  return depsByEnv.get(env)?.get(taskId) || {};
}
function clearDeps(env, taskId) {
  depsByEnv.get(env)?.delete(taskId);
}

function turnMetaPatch(turnMeta = {}, boundPrOverride = undefined) {
  return {
    ...(turnMeta.rootThreadId ? { rootThreadId: turnMeta.rootThreadId } : {}),
    ...(turnMeta.lastWorkTaskId ? { lastWorkTaskId: turnMeta.lastWorkTaskId } : {}),
    ...(turnMeta.boundBranch ? { boundBranch: turnMeta.boundBranch } : {}),
    ...(boundPrOverride !== undefined ? { boundPr: boundPrOverride } : (Object.hasOwn(turnMeta, "boundPr") && turnMeta.boundPr !== undefined ? { boundPr: turnMeta.boundPr } : {})),
    ...(turnMeta.branchState ? { branchState: turnMeta.branchState } : {}),
    ...(turnMeta.inheritBranch ? { inheritBranch: turnMeta.inheritBranch } : {}),
    ...(turnMeta.inheritHeadSha ? { inheritHeadSha: turnMeta.inheritHeadSha } : {}),
    ...(Array.isArray(turnMeta.inheritDiff) && turnMeta.inheritDiff.length ? { inheritDiff: turnMeta.inheritDiff } : {}),
    ...(turnMeta.inheritPr ? { inheritPr: turnMeta.inheritPr } : {}),
    ...(Array.isArray(turnMeta.associatedPrNumbers) && turnMeta.associatedPrNumbers.length ? { associatedPrNumbers: turnMeta.associatedPrNumbers } : {}),
  };
}

// Enqueue one task turn: persist user message + chatTurn(queued),
// schedule the chat alarm, return the saved record. No model call,
// no tool mount happens in the request.
export async function enqueueChatTurn({ env, existing = null, createBase = null, chatTurn: inputTurn, deps = {}, recordPatch = {} }) {
  const withId = inputTurn.turnId ? inputTurn : { ...inputTurn, turnId: crypto.randomUUID() };
  const chatTurn = { ...withId, timing: normalizeTurnTiming(withId, Date.parse(withId.startedAt || "") || Date.now()) };
  // Idempotent enqueue: same turnId already past queued (alarm step
  // in flight) is never overwritten back to queued (11:33 death).
  if (existing?.chatTurn?.turnId === chatTurn.turnId && existing.chatTurn.state !== "queued") {
    registerChatLoopDeps(env, existing.taskId, deps);
    if (isChatTurnActive(existing.chatTurn.state)) await scheduleChatTurn(env, existing).catch(() => {});
    return existing; }
  const base = existing || createBase;
  const messages = upsertTurnMessage(base?.messages || [], {
    role: "user", content: chatTurn.message, at: chatTurn.startedAt,
    ...(chatTurn.turnId ? { turnId: chatTurn.turnId } : {}), deliveryState: "synced",
  });
  const patch = {
    ...recordPatch, messages, chatTurn, lastTurnId: chatTurn.turnId,
    instruction: String(chatTurn.explicitMessage || chatTurn.message || "").slice(0, 140),
    lastError: null, ...turnMetaPatch(chatTurn.turnMeta), updatedAt: chatTurn.updatedAt,
  };
  const saved = existing
    ? await updateTaskRecord(env, existing, recordPatch.status === "CHAT" ? "CHAT" : null, patch)
    : await createTaskRecord(env, { ...createBase, ...patch });
  registerChatLoopDeps(env, saved.taskId, deps);
  // First intermediate event, emitted at enqueue so a subscriber that opened before the POST sees motion within 2s (12:25).
  await appendTaskEvents(env, saved, [{ type: "turn.stage", data: { turnId: chatTurn.turnId, stage: "queued", label: "已入队，正在启动", elapsedMs: 0, ...flatTimingFields(chatTurn) } }]).catch(() => {});
  await scheduleChatTurn(env, saved).catch(() => {});
  return saved;
}
function resultKindFor(chatTurn, outcome, kind) {
  if (chatTurn.resultKindBase === "running") return outcome === "awaiting_approval" ? "running_clarify" : "running_chat";
  return kind || (outcome === "awaiting_approval" ? "clarify" : "chat");
}
async function emitTurnFinished(env, task, chatTurn, result) {
  await appendTaskEvents(env, task, [{
    type: "chat.turn.finished",
    data: {
      turnId: chatTurn.turnId, state: chatTurn.state,
      reply: chatTurn.state === "awaiting_approval" ? "" : (result.reply || ""),
      approvalCard: result.approvalCard || null, pendingAction: result.pendingAction || null,
      modelUsed: result.modelUsed || null, kind: resultKindFor(chatTurn, result.outcome, result.kind),
      ...flatTimingFields(chatTurn),
      ...(result.error ? { error: result.error } : {}),
      ...(chatTurn.state === "failed" ? { retryable: true, failedStep: chatTurn.failedStep || null, attempt: chatTurn.attempt || 0 } : {}),
      ...(result.budgetExceeded ? { budgetLimit: result.budgetExceeded.exceeded.map((e) => e.limit).join(","), budgetUsed: result.budgetExceeded.exceeded[0]?.used ?? null, budgetMax: result.budgetExceeded.exceeded[0]?.max ?? null, completedSteps: result.budgetExceeded.usage?.completedSteps ?? null } : {}),
      ...(result.generatedFiles?.length ? { generatedFiles: result.generatedFiles } : {}),
      ...(result.toolCalls?.length ? { toolCallCount: result.toolCalls.length } : {}),
    },
  }]).catch(() => {});
}
// Post-decision wiring every approval path shares: a resumed turn is
// scheduled on the chat alarm (deps registered for a same-isolate
// step); a settled turn emits chat.turn.finished so subscribers
// render the final reply. Returns the wire fields for the response.
export async function afterApprovalDecision(env, saved, { reply = "", kind = "chat", deps = {} } = {}) {
  const chatTurn = saved?.chatTurn;
  if (!chatTurn) return {};
  if (chatTurn.state === "executing") {
    registerChatLoopDeps(env, saved.taskId, deps);
    await scheduleChatTurn(env, saved).catch(() => {});
    return { turnId: chatTurn.turnId, resumed: true, chatTurnState: "executing" };
  }
  if (chatTurn.state === "done") {
    clearDeps(env, saved.taskId);
    await emitTurnFinished(env, saved, chatTurn, { outcome: "done", kind, reply: reply || chatTurn.reply || "", modelUsed: chatTurn.modelUsed || null, toolCalls: chatTurn.executedCalls || [] });
    return { turnId: chatTurn.turnId, resumed: false, chatTurnState: "done" };
  }
  if (chatTurn.state === "awaiting_approval") {
    await emitTurnFinished(env, saved, chatTurn, { outcome: "awaiting_approval", kind, reply: "", approvalCard: saved.pendingAction?.approvalCard || chatTurn.pendingAction?.approvalCard || null, pendingAction: saved.pendingAction || chatTurn.pendingAction || null, modelUsed: chatTurn.modelUsed || null, toolCalls: chatTurn.executedCalls || [] });
    return { turnId: chatTurn.turnId, resumed: false, chatTurnState: "awaiting_approval" };
  }
  return { turnId: chatTurn.turnId, resumed: false, chatTurnState: chatTurn.state };
}
function limitOf(env, chatTurn, envKey, field, fallback) {
  const fromEnv = Number(env?.[envKey]);
  if (Number.isSafeInteger(fromEnv) && fromEnv > 0) return fromEnv;
  const own = Number(chatTurn?.[field]);
  return Number.isSafeInteger(own) && own > 0 ? own : fallback;
}
// Manual retry of a failed turn from its failed step: durable
// messages/executedCalls are kept verbatim, so completed tool calls
// never re-run; only the failed round is re-entered. The step-retry
// budget resets; model attempts keep accumulating until the limit,
// and an explicit retry past the limit starts a fresh attempt budget.
export async function retryChatTurn(env, task, { turnId = null, deps = {} } = {}) {
  const fresh = (task?.userId && task?.repo && task?.taskId
    ? await getTaskRecord(env, task.userId, task.repo, task.taskId).catch(() => null) : null) || task;
  const chatTurn = fresh?.chatTurn;
  if (fresh?.status === "CANCELLED" || chatTurn?.state === "cancelled") return { ok: false, error: "task_cancelled", task: fresh };
  if (!chatTurn || chatTurn.state !== "failed") return { ok: false, error: "chat_turn_not_failed", task: fresh };
  if (turnId && chatTurn.turnId && String(turnId) !== String(chatTurn.turnId)) return { ok: false, error: "chat_turn_mismatch", task: fresh };
  const maxModelAttempts = limitOf(env, chatTurn, "CHAT_TURN_MAX_MODEL_ATTEMPTS", "maxModelAttempts", 8);
  const now = new Date().toISOString();
  const nextTurn = {
    ...chatTurn, state: "queued", reply: null, error: null, pendingAction: null,
    // Manual retry is the real retry entry: fresh budget window from
    // the failed step, completed tool calls kept and never re-run.
    budget: taskBudget(env || {}, chatTurn.budget), budgetActiveMs: 0, budgetSegmentStartedAt: Date.now(),
    budgetBaseRound: chatTurn.round || 0,
    budgetBaseToolCalls: (chatTurn.executedCalls || []).filter((c) => !c?.deduplicated).length, awaitingSince: null, timing: reopenTurnTiming(chatTurn), approvedExecution: null,
    attempt: (chatTurn.attempt || 0) >= maxModelAttempts ? 0 : (chatTurn.attempt || 0),
    stepAttempts: 0, retryAt: null, retryRequestedAt: now,
    leaseId: null, leaseUntil: null, updatedAt: now,
  };
  const saved = await updateTaskRecord(env, fresh, null, { chatTurn: nextTurn, pendingAction: null, lastError: null, updatedAt: now });
  registerChatLoopDeps(env, saved.taskId, deps);
  await scheduleChatTurn(env, saved).catch(() => {});
  return { ok: true, task: saved, chatTurn: nextTurn };
}
function providerFor(env, chatTurn, deps) {
  if (deps.provider) return deps.provider;
  try {
    return getProvider(env, {
      ...(chatTurn.preferredProvider ? { preferredProvider: chatTurn.preferredProvider } : {}),
      ...(chatTurn.preferredModel ? { preferredModel: chatTurn.preferredModel } : {}),
      ...(Array.isArray(chatTurn.providerOrder) ? { providerOrder: chatTurn.providerOrder } : {}),
      rotateKeysOn429: chatTurn.rotateKeysOn429 !== false,
      taskMode: chatTurn.mode === "task",
    });
  } catch (error) {
    // Explicit template turns synthesize the card with zero model
    // calls; a dead provider must not block them.
    if (parseExplicitExecIntent(chatTurn.explicitMessage || chatTurn.message)) return null;
    throw error;
  }
}
// Advance one durable step: a single model round (or the terminal
// handling of it). Returns the structured step result; suspended
// results have already re-scheduled the next chat alarm via the DO.
export async function advanceChatTurn(env, task, depsOverride = {}) {
  const fresh = (task?.userId && task?.repo && task?.taskId
    ? await getTaskRecord(env, task.userId, task.repo, task.taskId).catch(() => null) : null) || task;
  const chatTurn = fresh?.chatTurn;
  if (!chatTurn || !isChatTurnActive(chatTurn.state)) return { outcome: chatTurn?.state || "idle", task: fresh };
  const now = Date.now();
  if (Number(chatTurn.leaseUntil) > now && !depsOverride.force) {
    return { outcome: "leased", task: fresh, rescheduleAt: Number(chatTurn.leaseUntil) + 1 };
  }
  // Automatic step retry backoff: the alarm lane re-enters at retryAt.
  if (Number(chatTurn.retryAt) > now && !depsOverride.force) {
    return { outcome: "retry_wait", task: fresh, rescheduleAt: Number(chatTurn.retryAt) };
  }
  // Ordinary chat runs synchronously in the request; the alarm is
  // only its crash-recovery path, so give the request first claim.
  const startedMs = Date.parse(chatTurn.startedAt || "") || now;
  if (chatTurn.mode === "chat" && chatTurn.state === "queued" && !chatTurn.retryRequestedAt && now - startedMs < 20000 && !depsOverride.force) {
    return { outcome: "waiting_sync", task: fresh, rescheduleAt: startedMs + 20000 };
  }
  const deps = { ...registeredDeps(env, fresh.taskId), ...depsOverride };
  if (chatTurn.approvedExecution?.pendingAction) {
    const leaseId = crypto.randomUUID();
    let leasedExec;
    try {
      leasedExec = await updateTaskRecord(env, fresh, fresh.status === "CANCELLED" ? "CANCELLED" : null, {
        chatTurn: { ...chatTurn, state: "executing", leaseId, leaseUntil: now + 240000, updatedAt: new Date().toISOString() },
      });
    } catch (error) {
      if (/invalid_chat_turn|task_cancelled/.test(String(error?.message || ""))) return { outcome: "idle", task: fresh, error: error.message };
      throw error;
    }
    const execStep = await runApprovedExecutionStep(env, leasedExec, deps);
    const savedExec = execStep?.task || leasedExec;
    if (execStep?.outcome === "approved_execution_resume") {
      registerChatLoopDeps(env, savedExec.taskId, deps);
      await scheduleChatTurn(env, savedExec).catch(() => {});
      return { outcome: "suspended", kind: "chat", reply: "", approvalCard: null, pendingAction: null, task: savedExec, chatTurn: savedExec.chatTurn };
    }
    if (execStep?.outcome === "approved_execution_retryable") {
      await emitTurnFinished(env, savedExec, savedExec.chatTurn, { outcome: "awaiting_approval", kind: execStep.kind, reply: "", approvalCard: execStep.approvalCard, pendingAction: execStep.pendingAction, modelUsed: savedExec.chatTurn?.modelUsed || null, toolCalls: savedExec.chatTurn?.executedCalls || [] });
      return { outcome: "awaiting_approval", kind: "clarify", reply: "", approvalCard: execStep.approvalCard, pendingAction: execStep.pendingAction, task: savedExec, chatTurn: savedExec.chatTurn };
    }
    clearDeps(env, savedExec.taskId);
    const execState = savedExec.chatTurn?.state || "done";
    await emitTurnFinished(env, savedExec, savedExec.chatTurn, { outcome: execState, kind: execStep?.kind || "chat", reply: execStep?.reply || savedExec.chatTurn?.reply || "", modelUsed: savedExec.chatTurn?.modelUsed || null, toolCalls: savedExec.chatTurn?.executedCalls || [] });
    return { outcome: execState, kind: resultKindFor(savedExec.chatTurn, execState, execStep?.kind), reply: execStep?.reply || "", approvalCard: null, pendingAction: null, task: savedExec, chatTurn: savedExec.chatTurn, ...(execStep?.commandExecution ? { commandExecution: execStep.commandExecution } : {}) };
  }
  const budget = taskBudget(env || {}, chatTurn.budget);
  const preUsageTurn = { ...chatTurn, steps: chatTurn.steps || [] };
  let preCheck = chatTurn.mode === "task" ? budgetExceeded(preUsageTurn, budget, now) : null;
  // Report-round exemption: settled tool results are owed a report
  // even at the round/tool-call cap (e.g. approval landed the write);
  // the duration cap still applies. The step runs tool-capped, so a
  // model that tries new tool calls there hits the budget failure.
  const reportOnly = (chatTurn.messages || []).at(-1)?.role === "tool";
  if (preCheck && reportOnly && preCheck.exceeded.every((e) => e.limit !== "maxDurationMs")) preCheck = null;
  const leaseId = crypto.randomUUID();
  let leased;
  try {
    leased = await updateTaskRecord(env, fresh, fresh.status === "CANCELLED" ? "CANCELLED" : null, {
      chatTurn: { ...chatTurn, state: "planning", budget, ...openBudgetSegment({ ...chatTurn, budgetActiveMs: budgetUsage(preUsageTurn, now).activeMs, budgetSegmentStartedAt: null }, now), awaitingSince: null, leaseId, leaseUntil: now + 240000, updatedAt: new Date().toISOString() },
    });
  } catch (error) {
    if (/invalid_chat_turn|task_cancelled/.test(String(error?.message || ""))) return { outcome: "idle", task: fresh, error: error.message };
    throw error;
  }
  const turn = leased.chatTurn;
  const budgetStartedMs = Number(turn.budgetSegmentStartedAt) || now;
  const user = turn.user || { userId: leased.userId, actorId: leased.userId, actorType: "user", authnMethod: "cloudflare-access" };
  let captured = null;
  let result;
  try {
    if (leased.status === "CANCELLED") {
      result = { outcome: "cancelled", kind: "chat", reply: "任务已停止，这一轮没有继续执行。", approvalCard: null, pendingAction: null, modelUsed: turn.modelUsed || null, toolCalls: turn.executedCalls || [], state: { messages: turn.messages || [], executedCalls: turn.executedCalls || [], round: turn.round || 0, generatedFiles: turn.generatedFiles || [], turnStartedMs: budgetStartedMs }, step: { round: turn.round || 0, state: "cancelled", model: null, toolCalls: [], result: "task_cancelled", errorClass: "task_cancelled", durationMs: 0, at: new Date().toISOString() } };
    } else if (preCheck) {
      result = { outcome: "failed", kind: "chat", reply: budgetExceededReply(preCheck), error: "task_budget_exceeded", budgetExceeded: preCheck, approvalCard: null, pendingAction: null, modelUsed: turn.modelUsed || null, toolCalls: turn.executedCalls || [], state: { messages: turn.messages || [], executedCalls: turn.executedCalls || [], round: turn.round || 0, generatedFiles: turn.generatedFiles || [], turnStartedMs: budgetStartedMs }, step: { round: turn.round || 0, state: "failed", model: turn.modelUsed || null, toolCalls: [], result: budgetExceededReply(preCheck), errorClass: "task_budget_exceeded", durationMs: 0, at: new Date().toISOString() } };
    } else if (turn.mode === "chat") {
      result = await runPlainChatStep(env, leased, turn, deps);
    } else {
      const provider = providerFor(env, turn, deps);
      result = await runChatToolLoop({
        env, user, repo: leased.repo, chatTask: leased, canonicalThread: leased, provider,
        message: turn.message, explicitMessage: turn.explicitMessage,
        historyMsgs: turn.historyMsgs || [], continuityBlock: turn.continuityBlock || "",
        boundBranch: turn.boundBranch, boundPayload: turn.boundPayload || {},
        persist: async (args) => { captured = args; return leased; },
        listSpecs: deps.listSpecs, callTool: deps.callTool,
        executeWorkspace: deps.executeWorkspace, runnerDispatch: deps.runnerDispatch,
        turnId: turn.turnId, maxRoundsThisStep: 1,
        budget: { ...budget, maxRounds: reportOnly ? Math.max(budget.maxRounds, (turn.round || 0) - (turn.budgetBaseRound || 0) + 1) : budget.maxRounds, baseRound: turn.budgetBaseRound || 0, baseToolCalls: turn.budgetBaseToolCalls || 0, activeMsAtStart: turn.budgetActiveMs || 0, segmentStartedAt: turn.budgetSegmentStartedAt || now },
        resume: turn.messages?.length ? {
          messages: turn.messages, executedCalls: turn.executedCalls || [], round: turn.round || 0,
          generatedFiles: turn.generatedFiles || [], turnStartedMs: budgetStartedMs,
          modelUsed: turn.modelUsed || null, narration: turn.narration, turnStartSeq: turn.turnStartSeq,
        } : { turnStartedMs: budgetStartedMs },
      });
    }
  } catch (error) {
    const failure = humanizeToolError(error, { repo: leased.repo });
    console.error("chat_turn_step_failed", JSON.stringify({ code: failure.machineCode, detail: String(error?.detail || error?.message || error).slice(0, 300), turnId: turn.turnId }));
    result = {
      outcome: "failed", kind: "chat", reply: failure.humanMessage, error: failure.machineCode,
      providerFailure: isProviderError(error) || /^provider_/.test(failure.machineCode),
      providerAttempts: Math.max(1, Number(error?.attemptCount) || 1),
      approvalCard: null, pendingAction: null, modelUsed: turn.modelUsed || null,
      toolCalls: error?.chatState?.executedCalls || turn.executedCalls || [],
      state: error?.chatState || { messages: turn.messages || [], executedCalls: turn.executedCalls || [], round: turn.round || 0, generatedFiles: turn.generatedFiles || [], turnStartedMs: budgetStartedMs },
      step: error?.chatStep || { round: turn.round || 0, state: "failed", model: null, toolCalls: [], result: failure.humanMessage, errorClass: failure.machineCode, durationMs: Date.now() - now, at: new Date().toISOString() },
    };
  }
  // Segment 2 failure policy (invariants 5/7): provider rotation
  // failures count toward the per-round model attempt budget and land
  // failed with classification + retry entry (never silent retry);
  // runner step failures auto-retry the same step with exponential
  // backoff up to the step budget, then land failed the same way.
  // Post-step: a suspended turn already at a cap would only fail on
  // the next step; land it failed now with the same evidence. An
  // awaiting card is never voided by this check — the pre-check
  // after the decision (wait excluded) governs the resume.
  if (result.outcome === "suspended" && turn.mode === "task") {
    const postTurn = { ...turn, round: result.state?.round ?? turn.round, executedCalls: result.state?.executedCalls || turn.executedCalls || [], steps: [...(turn.steps || []), ...(result.step ? [result.step] : [])] };
    const postCheck = budgetExceeded(postTurn, budget);
    const nextReportOnly = (result.state?.messages || []).at(-1)?.role === "tool";
    if (postCheck && !(nextReportOnly && postCheck.exceeded.every((e) => e.limit !== "maxDurationMs"))) {
      result = { ...result, outcome: "failed", reply: budgetExceededReply(postCheck), error: "task_budget_exceeded", budgetExceeded: postCheck, pendingAction: null, approvalCard: null,
        step: result.step ? { ...result.step, state: "failed", errorClass: "task_budget_exceeded" } : result.step };
    }
  }
  const maxModelAttempts = limitOf(env, turn, "CHAT_TURN_MAX_MODEL_ATTEMPTS", "maxModelAttempts", 8);
  const maxStepRetries = limitOf(env, turn, "CHAT_TURN_MAX_STEP_RETRIES", "maxStepRetries", 3);
  let attempt = turn.attempt || 0, stepAttempts = turn.stepAttempts || 0, retryAt = null, autoRetry = false;
  if (result.outcome === "failed") {
    const errorClass = result.step?.errorClass || result.error || "step_failed";
    const providerFailure = Boolean(result.providerFailure) || /^provider_/.test(String(errorClass));
    if (providerFailure) {
      attempt += Math.max(1, Number(result.providerAttempts) || 1);
      if (attempt >= maxModelAttempts) {
        result = { ...result, error: "model_attempt_limit_exceeded",
          reply: "模型轮换重试已达上限（本轮已尝试 " + attempt + " 次，上限 " + maxModelAttempts + " 次；失败分类：" + errorClass + "），这一轮停在失败步、已完成的工具调用不会重跑。点重试可从失败步续跑。" };
        if (result.step) result.step = { ...result.step, errorClass: "model_attempt_limit_exceeded" };
      }
    } else if (errorClass !== "task_budget_exceeded" && stepAttempts < maxStepRetries) {
      autoRetry = true;
      stepAttempts += 1;
      const baseMs = Math.max(1, Number(env?.CHAT_TURN_RETRY_BASE_MS) || 1000);
      retryAt = Date.now() + Math.min(30000, baseMs * 2 ** (stepAttempts - 1));
      result = { ...result, outcome: "retry_scheduled", retryAt, stepAttempts,
        step: result.step ? { ...result.step, state: "failed", errorClass, retryAttempt: stepAttempts, retryAt } : result.step };
    } else if (errorClass !== "task_budget_exceeded" && stepAttempts > 0) {
      result = { ...result, reply: (result.reply || "这一步失败了。") + "（自动重试 " + stepAttempts + " 次仍失败，分类：" + errorClass + "；点重试可从失败步续跑，已完成的工具调用不会重跑。）" };
    }
  } else if (["suspended", "awaiting_approval", "done"].includes(result.outcome)) {
    attempt = 0; stepAttempts = 0;
  }
  const stateByOutcome = { suspended: "planning", retry_scheduled: "planning", awaiting_approval: "awaiting_approval", done: "done", failed: "failed", cancelled: "cancelled" };
  const nextState = stateByOutcome[result.outcome] || "failed";
  const terminal = isChatTurnTerminal(nextState) || nextState === "awaiting_approval";
  const pendingAction = result.outcome === "suspended" ? (leased.pendingAction || null)
    : (result.pendingAction ?? captured?.pendingAction ?? null);
  const nextTurn = {
    ...turn, state: nextState, round: result.state?.round ?? turn.round ?? 0,
    steps: [...(turn.steps || []), ...(result.step ? [result.step] : [])],
    messages: result.state?.messages || turn.messages || [],
    executedCalls: result.state?.executedCalls || turn.executedCalls || [],
    generatedFiles: result.state?.generatedFiles || result.generatedFiles || turn.generatedFiles || [],
    narration: result.state?.narration ?? turn.narration ?? null,
    turnStartSeq: result.state?.turnStartSeq ?? turn.turnStartSeq ?? null,
    reply: nextState === "awaiting_approval" ? null : terminal ? (result.reply || "") : (turn.reply || null),
    error: nextState === "failed" ? (result.error || null) : null, modelUsed: result.modelUsed || turn.modelUsed || null,
    attempt, maxModelAttempts, stepAttempts, maxStepRetries, retryAt, budget,
    // Fold active time when parking/terminal; keep the segment open
    // while suspended/retrying so duration keeps accruing honestly.
    ...(terminal ? foldBudgetSegment(turn, Date.now()) : openBudgetSegment(turn, Date.now())),
    awaitingSince: nextState === "awaiting_approval" ? new Date().toISOString() : null,
    timing: nextState === "awaiting_approval" ? parkTurnTiming(turn)
      : isChatTurnTerminal(nextState) ? finishTurnTiming(turn) : normalizeTurnTiming(turn),
    failedStep: nextState === "failed"
      ? { round: result.step?.round ?? turn.round ?? 0, state: result.step?.state || "model_turn", errorClass: result.step?.errorClass || result.error || "step_failed", attempt, stepAttempts, at: new Date().toISOString() }
      : (autoRetry ? (turn.failedStep || null) : null),
    pendingAction, leaseId: null, leaseUntil: null, updatedAt: new Date().toISOString(),
  };
  let messages = leased.messages || [];
  if (terminal && nextState !== "awaiting_approval" && result.reply) {
    messages = upsertTurnMessage(messages, {
      role: "assistant", content: result.reply, kind: captured?.kind || result.kind || "chat",
      ...(turn.turnId ? { turnId: turn.turnId } : {}), deliveryState: "synced",
      modelUsed: nextTurn.modelUsed, at: nextTurn.updatedAt,
    });
  }
  const finalizePatch = {
    messages, chatTurn: nextTurn, lastTurnId: turn.turnId, pendingAction,
    modelUsed: nextTurn.modelUsed,
    attachments: [...(leased.attachments || []), ...(turn.attachments || [])].slice(-8),
    ...(nextState === "failed" ? { lastError: result.reply || result.error || null } : { lastError: null }),
    ...turnMetaPatch(turn.turnMeta, captured?.boundPr),
    updatedAt: nextTurn.updatedAt,
  };
  let saved;
  try {
    saved = await updateTaskRecord(env, leased, leased.status === "CANCELLED" ? "CANCELLED" : null, finalizePatch);
  } catch (error) {
    // Stop landed mid-step: the record is CANCELLED and its chatTurn is
    // already cancelled; land this step's record on top of that truth
    // instead of resurrecting the turn.
    if (!/task_cancelled|invalid_chat_turn/.test(String(error?.message || ""))) throw error;
    const current = await getTaskRecord(env, leased.userId, leased.repo, leased.taskId).catch(() => null);
    // Terminal turn landed mid-step: never resurrect it.
    if (current && current.chatTurn?.turnId === turn.turnId && isChatTurnTerminal(current.chatTurn?.state) && current.status !== "CANCELLED") {
      console.error("chat_turn_step_superseded", JSON.stringify({ turnId: turn.turnId, state: current.chatTurn.state, stepOutcome: result.outcome }));
      clearDeps(env, current.taskId);
      return { ...result, outcome: current.chatTurn.state, reply: current.chatTurn.reply || result.reply || "", pendingAction: null, task: current, chatTurn: current.chatTurn }; }
    if (!current || current.status !== "CANCELLED") throw error;
    nextTurn.state = "cancelled";
    nextTurn.steps = [...(current.chatTurn?.steps || []), ...(result.step ? [result.step] : [])];
    saved = await updateTaskRecord(env, current, "CANCELLED", { ...finalizePatch, chatTurn: nextTurn, pendingAction: null });
    result = { ...result, outcome: "cancelled", reply: result.reply || "任务已停止，这一轮没有继续执行。" };
  }
  if (terminal) {
    clearDeps(env, saved.taskId);
    await emitTurnFinished(env, saved, nextTurn, { ...result, pendingAction });
  } else {
    await scheduleChatTurn(env, saved, retryAt ? Math.max(1, retryAt - Date.now()) : 0).catch(() => {});
  }
  return { ...result, ...(nextState === "failed" ? { retryable: true, failedStep: nextTurn.failedStep } : {}), kind: resultKindFor(turn, result.outcome, result.kind), pendingAction, task: saved, chatTurn: nextTurn };
}
// Crash-recovery for an ordinary chat turn whose request died: same
// zero-tool streaming shape as the synchronous path.
async function runPlainChatStep(env, task, turn, deps) {
  const provider = providerFor(env, turn, deps);
  const startedMs = Date.now();
  const deltaQueue = createDeltaQueue({ emit: (events) => emitThreadEvents(env, task, events), turnId: turn.turnId });
  const msgs = [
    { role: "system", content: "你是简洁的工程助手。直接自然回复用户。" + (turn.continuityBlock ? "\n\n" + turn.continuityBlock : "") },
    ...(turn.historyMsgs || []),
    { role: "user", content: turn.message },
  ];
  let reply = "";
  if (typeof provider?.completeDetailed === "function") {
    reply = (await provider.completeDetailed(msgs, { timeoutMs: 30000, jsonMode: false, onToken: deltaQueue.onToken(0) })).text;
  } else {
    reply = await provider.complete(msgs);
  }
  await deltaQueue.flush();
  const modelUsed = provider?.lastUsed || (provider ? { provider: provider.provider, model: provider.model } : null);
  return {
    outcome: "done", kind: "chat", reply: humanizeToolNamesInText(String(reply || "")), approvalCard: null, pendingAction: null,
    modelUsed, toolCalls: [], generatedFiles: [],
    state: { messages: [], executedCalls: [], round: 1, generatedFiles: [], turnStartedMs: Date.parse(turn.startedAt || "") || startedMs },
    step: { round: 0, state: "done", model: modelUsed, toolCalls: [], result: String(reply || "").slice(0, 2000), durationMs: Date.now() - startedMs, at: new Date().toISOString() },
  };
}

