// Persistent chat-turn loop (segment 1): task-intent chat turns are
// enqueued as a durable chatTurn on the task record and advanced one
// model round per Durable Object chat-alarm step. The HTTP request
// only enqueues (202 queued_task); the alarm lane owns execution, so
// a dead process/isolate resumes from chatTurn.messages +
// executedCalls without re-running completed rounds. Ordinary chat
// (mode "chat") stays synchronous in entry.mjs; its chatTurn exists
// for idempotency/state and as a crash-recovery fallback here.
import { getProvider, isTaskLikeMessage } from "../providers/index.mjs";
import { appendTaskEvents, createTaskRecord, getTaskRecord, scheduleChatTurn, updateTaskRecord } from "../workflow/task-store.mjs";
import { isChatTurnActive, isChatTurnTerminal } from "../contracts/v1/task-state.mjs";
import { hasWriteBatchIntent, parseExplicitExecIntent } from "./explicit-exec-intent.mjs";
import { runChatToolLoop, emitThreadEvents } from "./tool-loop.mjs";
import { createDeltaQueue } from "./delta-queue.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs";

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
} = {}) {
  return {
    turnId: turnId || null, state, mode, resultKindBase, round: 0, steps: [],
    message, explicitMessage, historyMsgs, continuityBlock, boundBranch, boundPayload, turnMeta,
    preferredProvider: preferredProvider || "", preferredModel: preferredModel || "",
    providerOrder: Array.isArray(providerOrder) ? providerOrder : null,
    rotateKeysOn429: rotateKeysOn429 !== false, attachments,
    user: user ? { userId: user.userId, actorId: user.actorId || user.userId, actorType: user.actorType || "user", authnMethod: user.authnMethod || "cloudflare-access" } : null,
    messages: [], executedCalls: [], generatedFiles: [], narration: null, turnStartSeq: null,
    startedAt, updatedAt: startedAt, reply: null, error: null, modelUsed: null, pendingAction: null,
    leaseId: null, leaseUntil: null,
  };
}

// In-process dependency registry: HTTP entry points register the
// provider/tool seams they were constructed with (tests, guarded
// provider) so a same-isolate alarm step reuses them. A cold isolate
// rebuilds the provider from chatTurn preferences instead — the
// durable state never depends on this registry.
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
export async function enqueueChatTurn({ env, existing = null, createBase = null, chatTurn, deps = {}, recordPatch = {} }) {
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
      turnId: chatTurn.turnId, state: chatTurn.state, reply: result.reply || "",
      approvalCard: result.approvalCard || null, pendingAction: result.pendingAction || null,
      modelUsed: result.modelUsed || null, kind: resultKindFor(chatTurn, result.outcome, result.kind),
      ...(result.error ? { error: result.error } : {}),
      ...(result.generatedFiles?.length ? { generatedFiles: result.generatedFiles } : {}),
      ...(result.toolCalls?.length ? { toolCallCount: result.toolCalls.length } : {}),
    },
  }]).catch(() => {});
}

// Approval decision consumed the parked turn: awaiting_approval ->
// done (or stays awaiting on a retryable keep-card outcome).
export function chatTurnDecisionPatch(task, reply, pendingAction) {
  const chatTurn = task?.chatTurn;
  if (!chatTurn || chatTurn.state !== "awaiting_approval") return {};
  return {
    chatTurn: {
      ...chatTurn, state: pendingAction ? "awaiting_approval" : "done",
      reply: reply ?? chatTurn.reply, pendingAction: pendingAction || null,
      leaseId: null, leaseUntil: null, updatedAt: new Date().toISOString(),
    },
  };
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
  // Ordinary chat runs synchronously in the request; the alarm is
  // only its crash-recovery path, so give the request first claim.
  const startedMs = Date.parse(chatTurn.startedAt || "") || now;
  if (chatTurn.mode === "chat" && chatTurn.state === "queued" && now - startedMs < 20000 && !depsOverride.force) {
    return { outcome: "waiting_sync", task: fresh, rescheduleAt: startedMs + 20000 };
  }
  const deps = { ...registeredDeps(env, fresh.taskId), ...depsOverride };
  const leaseId = crypto.randomUUID();
  let leased;
  try {
    leased = await updateTaskRecord(env, fresh, fresh.status === "CANCELLED" ? "CANCELLED" : null, {
      chatTurn: { ...chatTurn, state: "planning", leaseId, leaseUntil: now + 240000, updatedAt: new Date().toISOString() },
    });
  } catch (error) {
    if (/invalid_chat_turn|task_cancelled/.test(String(error?.message || ""))) return { outcome: "idle", task: fresh, error: error.message };
    throw error;
  }
  const turn = leased.chatTurn;
  const user = turn.user || { userId: leased.userId, actorId: leased.userId, actorType: "user", authnMethod: "cloudflare-access" };
  let captured = null;
  let result;
  try {
    if (leased.status === "CANCELLED") {
      result = { outcome: "cancelled", kind: "chat", reply: "任务已停止，这一轮没有继续执行。", approvalCard: null, pendingAction: null, modelUsed: turn.modelUsed || null, toolCalls: turn.executedCalls || [], state: { messages: turn.messages || [], executedCalls: turn.executedCalls || [], round: turn.round || 0, generatedFiles: turn.generatedFiles || [], turnStartedMs: startedMs }, step: { round: turn.round || 0, state: "cancelled", model: null, toolCalls: [], result: "task_cancelled", errorClass: "task_cancelled", durationMs: 0, at: new Date().toISOString() } };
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
        resume: turn.messages?.length ? {
          messages: turn.messages, executedCalls: turn.executedCalls || [], round: turn.round || 0,
          generatedFiles: turn.generatedFiles || [], turnStartedMs: startedMs,
          modelUsed: turn.modelUsed || null, narration: turn.narration, turnStartSeq: turn.turnStartSeq,
        } : { turnStartedMs: startedMs },
      });
    }
  } catch (error) {
    const failure = humanizeToolError(error, { repo: leased.repo });
    console.error("chat_turn_step_failed", JSON.stringify({ code: failure.machineCode, detail: String(error?.detail || error?.message || error).slice(0, 300), turnId: turn.turnId }));
    result = {
      outcome: "failed", kind: "chat", reply: failure.humanMessage, error: failure.machineCode,
      approvalCard: null, pendingAction: null, modelUsed: turn.modelUsed || null,
      toolCalls: error?.chatState?.executedCalls || turn.executedCalls || [],
      state: error?.chatState || { messages: turn.messages || [], executedCalls: turn.executedCalls || [], round: turn.round || 0, generatedFiles: turn.generatedFiles || [], turnStartedMs: startedMs },
      step: error?.chatStep || { round: turn.round || 0, state: "failed", model: null, toolCalls: [], result: failure.humanMessage, errorClass: failure.machineCode, durationMs: Date.now() - now, at: new Date().toISOString() },
    };
  }
  const stateByOutcome = { suspended: "planning", awaiting_approval: "awaiting_approval", done: "done", failed: "failed", cancelled: "cancelled" };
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
    reply: terminal ? (result.reply || "") : (turn.reply || null),
    error: result.error || null, modelUsed: result.modelUsed || turn.modelUsed || null,
    pendingAction, leaseId: null, leaseUntil: null, updatedAt: new Date().toISOString(),
  };
  let messages = leased.messages || [];
  if (terminal && result.reply) {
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
    await scheduleChatTurn(env, saved).catch(() => {});
  }
  return { ...result, kind: resultKindFor(turn, result.outcome, result.kind), pendingAction, task: saved, chatTurn: nextTurn };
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
    outcome: "done", kind: "chat", reply: String(reply || ""), approvalCard: null, pendingAction: null,
    modelUsed, toolCalls: [], generatedFiles: [],
    state: { messages: [], executedCalls: [], round: 1, generatedFiles: [], turnStartedMs: Date.parse(turn.startedAt || "") || startedMs },
    step: { round: 0, state: "done", model: modelUsed, toolCalls: [], result: String(reply || "").slice(0, 2000), durationMs: Date.now() - startedMs, at: new Date().toISOString() },
  };
}

// source_sha alignment 2026-12-28 persistent-loop-stage1
