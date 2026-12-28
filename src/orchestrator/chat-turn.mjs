// One chat turn: stable conversation record, subrequest budget, honest model signature.
import { handleChat } from "./entry.mjs";
import { readUserSettings } from "./settings.mjs";
import { authorize } from "./principal.mjs";
import { getProvider, isTaskLikeMessage } from "../providers/index.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { createTaskRecord, getTaskRecord, updateTaskRecord, hasTaskCatalogEntry } from "../workflow/task-store.mjs";
import { json } from "../shared/http.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { upsertTurnMessage, storedTurnReply } from "./turn-messages.mjs";
import { buildChatTurn, isChatTurnActive } from "./chat-loop-runner.mjs";
import { approvalPendingBlock } from "./approval-card.mjs";

export const TURN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
import { auditFor } from "../audit/index.mjs";
import {
  budgetMessage, createTurn, displayModel, instrumentEnv, nearLimit,
  resolveEndpoint, rotationFor, runTurn, scrubResponse,
} from "../shared/turn-budget.mjs";

const CONVERSATION_ID = /^chat-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function ensureConversation(env, user, repo, id, message, turnId) {
  const scope = { tenantId: user.userId, projectId: repo, resourceId: id };
  if (!authorize(user, "chat:send", scope).allowed || !authorize(user, "task:read", scope).allowed) return false;
  const now = new Date().toISOString();
  const userTurn = { role: "user", content: message, at: now, turnId, deliveryState: "pending" };
  let existing = await getTaskRecord(env, user.userId, repo, id);
  let preExisting = Boolean(existing);
  if (existing && (existing.userId !== user.userId || existing.repo !== repo || existing.taskId !== id)) return false;
  if (!existing) {
    if (await hasTaskCatalogEntry(env, user.userId, repo, id)) return { error: "thread_not_found", status: 404 };
    await auditFor(env, { userId: user.userId, repo, taskId: id }).write({
      eventId: crypto.randomUUID(), type: "chat.conversation.created", occurredAt: now, tenantId: user.userId,
      taskId: id, correlationId: crypto.randomUUID(), schemaVersion: "v1", payload: { threadType: "chat" },
    });
    try {
      existing = await createTaskRecord(env, {
        taskId: id, parentTaskId: null, threadType: "chat", userId: user.userId, repo, ref: "main",
        correlationId: crypto.randomUUID(), rootThreadId: id, status: "CHAT", version: 1, instruction: message.slice(0, 140),
        messages: [userTurn], attachments: [], steps: [], diff: [], branch: null, pr: null, error: null,
        // No chatTurn here: ensure only registers the conversation +
        // user message. Writing a queued chatTurn would arm the DO
        // chat alarm (syncChatAlarm) before entry enqueues the real
        // turn with full context; the alarm then advances to planning
        // and entry's queued overwrite dies planning->queued
        // (2026-12-28 11:33 long-task failure). Entry is the sole
        // chatTurn creator (enqueueChatTurn / plain-chat persist).
        lastTurnId: turnId,
        createdAt: now, updatedAt: now,
      });
    } catch (error) {
      if (/^task_index_upsert_http_/.test(error instanceof Error ? error.message : String(error))) throw error;
      existing = await getTaskRecord(env, user.userId, repo, id);
      preExisting = Boolean(existing);
      if (!existing || existing.userId !== user.userId || existing.repo !== repo || existing.taskId !== id) throw error;
    }
  }
  const isChatRecord = existing.threadType === "chat" || String(existing.taskId || "").startsWith("chat-");
  // One live turn per conversation: a different turnId arriving while a turn
  // is pending is queued, not started — it must not append its user message,
  // overwrite lastTurnId, or launch a second loop. The caller resends the
  // same turnId after the pending turn finishes and only then is it stored.
  // A pending turn stale for 10+ minutes is treated as crashed and taken over.
  const stored = storedTurnReply(existing, turnId);
  if (stored) return { kind: "complete", record: existing, reply: stored.content };
  const pendingAgeMs = Date.now() - (Date.parse(existing.updatedAt || "") || 0);
  if (preExisting && isChatTurnActive(existing.chatTurn?.state) && existing.chatTurn?.turnId && turnId && pendingAgeMs < 10 * 60 * 1000) {
    // Same turnId still running elsewhere, or a different live turn: either
    // way this submission is queued with its original id, never re-run.
    return { kind: "queued", status: 202, pendingTurnId: existing.chatTurn.turnId };
  }
  if (existing.status === "CANCELLED" && isChatRecord && turnId === existing.cancelledTurnId) {
    return { error: "turn_cancelled", status: 409, message: "这一轮已停止，请重新发送。" };
  }
  const isChatReset = existing.status === "CANCELLED" && isChatRecord && Boolean(turnId) && turnId !== existing.cancelledTurnId;
  const staleSameTurn = isChatTurnActive(existing.chatTurn?.state) && existing.chatTurn?.turnId === turnId;
  if (isChatReset || staleSameTurn || !(existing.messages || []).some((item) => item?.turnId === turnId && item.role === "user")) {
    const messages = (existing.messages || []).some((item) => item?.turnId === turnId && item.role === "user")
      ? existing.messages : [...(existing.messages || []), userTurn];
    // Same rule as creation: never pre-write a queued chatTurn here
    // (it arms the chat alarm before entry enqueues the real turn).
    // A parked awaiting_approval turn also stays untouched.
    await updateTaskRecord(env, existing, isChatReset ? "CHAT" : null, { messages, instruction: message.slice(0, 140), lastTurnId: turnId, lastError: null, ...(isChatReset ? { turnReset: true } : {}), updatedAt: now });
  }
  return true;
}

async function keepFailedTurn(env, user, repo, id, message, reply, modelUsed = null, turnId = "") {
  const record = await getTaskRecord(env, user.userId, repo, id);
  if (!record || record.userId !== user.userId || record.repo !== repo) return null;
  const at = new Date().toISOString();
  let messages = upsertTurnMessage(record.messages || [], { role: "user", content: message, at, ...(turnId ? { turnId } : {}), deliveryState: "pending" });
  messages = upsertTurnMessage(messages, { role: "assistant", content: reply, kind: "chat", ...(turnId ? { turnId } : {}), deliveryState: "failed", ...(modelUsed ? { modelUsed } : {}), at });
  const keepParked = record.chatTurn?.state === "awaiting_approval" && record.chatTurn.turnId !== turnId;
  const chatTurn = keepParked ? record.chatTurn
    : record.chatTurn?.turnId === turnId && !["done", "failed", "cancelled"].includes(record.chatTurn.state)
      ? { ...record.chatTurn, state: "failed", reply, error: reply, failedStep: { round: record.chatTurn.round || 0, state: record.chatTurn.state, errorClass: "turn_failed", at }, leaseId: null, leaseUntil: null, updatedAt: at }
      : { ...buildChatTurn({ turnId: turnId || null, mode: "chat", message, explicitMessage: message, state: "failed", startedAt: at }), reply, error: reply, failedStep: { round: 0, state: "model_turn", errorClass: "turn_failed", at }, updatedAt: at };
  return updateTaskRecord(env, record, null, { messages, lastTurnId: turnId || null, chatTurn, lastError: reply, ...(modelUsed ? { modelUsed } : {}), updatedAt: at });
}

function guardProvider(provider, turn, preferredModel, noticedRotationKey = "") {
  let rotation = null;
  const signature = () => {
    const used = provider.lastUsed || { provider: provider.provider, model: provider.model };
    return { provider: used.provider, model: displayModel(turn.lastSuccessfulModel || used.model), ...(rotation ? { rotation } : {}) };
  };
  const completeDetailed = async (messages, options = {}) => {
    const stop = () => ({ text: budgetMessage(turn), tool_calls: [] });
    if (nearLimit(turn)) { turn.stopped = true; return stop(); }
    const start = turn.attempts.length;
    rotation = null;
    try {
      const detail = await provider.completeDetailed(messages, options);
      const candidate = rotationFor(turn.attempts.slice(start), preferredModel);
      rotation = candidate && `${candidate.from}->${candidate.to}` !== noticedRotationKey ? candidate : null;
      return detail;
    } catch (error) {
      if (turn.stopped) return stop();
      throw error;
    }
  };
  return {
    completeDetailed,
    complete: async (messages, options = {}) => {
      const detail = await completeDetailed(messages, options);
      return options.detailed ? detail : detail.text;
    },
    get provider() { return provider.provider; },
    get model() { return displayModel(provider.model); },
    get lastUsed() { return signature(); },
  };
}

async function providerOptions(env, user, body, task = null) {
  const settings = await readUserSettings(env, user.userId);
  const preferredProvider = String(body.preferredProvider || task?.preferredProvider || settings.defaultProvider || "").trim().toLowerCase();
  const preferredModel = resolveEndpoint(env, String(body.preferredModel || task?.preferredModel || settings.defaultModel || "").trim().slice(0, 120));
  return {
    preferredProvider, preferredModel,
    ...(Array.isArray(task?.providerOrder) ? { providerOrder: task.providerOrder } : Array.isArray(settings.providerOrder) ? { providerOrder: settings.providerOrder } : {}),
    rotateKeysOn429: (task?.rotateKeysOn429 ?? settings.rotateKeysOn429) !== false,
    // Task/coding turns rank GLM 5.3 > Particle-1 > existing pool;
    // ordinary chat keeps the existing order and low reasoning effort.
    taskMode: Boolean(task && task.threadType !== "chat") || isTaskLikeMessage(body.message),
  };
}

async function runChat(request, env, user, turn) {
  const body = await request.clone().json().catch(() => null);
  if (!body || typeof body.message !== "string" || !body.message.trim()) {
    return json({ error: "chat_request_invalid", message: "消息请求无效，未发送。" }, 400);
  }
  const message = body.message.trim(), repo = typeof body.repo === "string" ? body.repo : "";
  const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
  const task = taskId && repo ? await getTaskRecord(env, user.userId, repo, taskId).catch(() => null) : null;
  const conversationInput = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
  const threadInput = typeof body.threadId === "string" ? body.threadId.trim() : "";
  const suppliedId = conversationInput || threadInput;
  const fieldsMatch = !conversationInput || !threadInput || conversationInput === threadInput;
  const validConversationId = fieldsMatch && CONVERSATION_ID.test(suppliedId);
  const idDecision = !validConversationId ? (suppliedId ? "reject_invalid" : "reject_missing") : taskId ? "task_continuation" : "reuse_existing";
  console.info("conversation_id_decision", JSON.stringify({
    outcome: idDecision,
    provided: Boolean(suppliedId),
    fieldsMatch,
    formatValid: CONVERSATION_ID.test(suppliedId),
  }));
  if (!validConversationId) {
    return json({
      error: suppliedId ? "conversation_id_invalid" : "conversation_id_required",
      message: suppliedId ? "对话 ID 无效或两个 ID 字段不一致，请从对话列表重新打开后重试。" : "发送消息前必须先打开或新建一条对话。",
    }, 400);
  }
  if (taskId && (!task || task.userId !== user.userId || task.repo !== repo || task.taskId !== taskId)) {
    return json({ error: "task_not_found", message: "当前任务记录不存在，已停止发送。" }, 404);
  }
  if (taskId) {
    const expectedConversationId = task.conversationThreadId || task.rootThreadId || task.taskId;
    if (expectedConversationId !== suppliedId) {
      return json({ error: "conversation_id_conflict", message: "当前任务不属于所打开的对话，已停止发送。" }, 409);
    }
  }
  const conversationId = suppliedId;
  // turnId is the client message id, minted once by the sender. The server
  // never regenerates it: a missing/invalid id is a 400, because inventing
  // one here is exactly how a resend becomes a duplicate user message.
  const turnId = typeof body.turnId === "string" ? body.turnId.trim() : "";
  if (!TURN_ID_RE.test(turnId)) {
    return json({
      error: turnId ? "turn_id_invalid" : "turn_id_required",
      message: "这条消息缺少有效的发送标识，未发送；请重新发送一次。",
    }, 400);
  }
  body.turnId = turnId;
  body.threadId = conversationId;
  body.conversationId = conversationId;
  // Idempotent replay: a completed turn returns its stored reply without
  // running the loop again; the same turn still pending is queued (202).
  if (repo) {
    for (const recordId of [...new Set([conversationId, taskId].filter(Boolean))]) {
      const record = recordId === taskId && task ? task : await getTaskRecord(env, user.userId, repo, recordId).catch(() => null);
      if (!record || record.userId !== user.userId || record.repo !== repo) continue;
      const stored = storedTurnReply(record, turnId);
      if (stored) return json({ kind: "chat", deduplicated: true, threadId: conversationId, turnId, reply: stored.content, modelUsed: stored.modelUsed || record.modelUsed || null, task: record });
      const pendingAgeMs = Date.now() - (Date.parse(record.updatedAt || "") || 0);
      if (isChatTurnActive(record.chatTurn?.state) && record.chatTurn?.turnId === turnId && pendingAgeMs < 10 * 60 * 1000
        && (record.messages || []).some((item) => item?.turnId === turnId && item.role === "user")) {
        return json({ kind: "queued", queued: true, threadId: conversationId, turnId, pendingTurnId: turnId, reply: "还在跑，你这条已排队，跑完接着回。" }, 202);
      }
    }
  }
  // Waiting-period intercept: a pending approval card blocks new
  // messages before anything is appended or enqueued (no turn叠加).
  if (repo) {
    const record = await getTaskRecord(env, user.userId, repo, taskId || conversationId).catch(() => null);
    const block = record && record.userId === user.userId && record.repo === repo ? approvalPendingBlock(record, turnId) : null;
    if (block) return json({ kind: "chat", approvalPending: true, threadId: conversationId, turnId, reply: block.message, message: block.message, error: block.error, pendingAction: block.pendingAction, approvalCard: block.approvalCard, task: record }, 409);
  }
  const options = {};
  options.ensureConversation = (id, prompt, idempotencyKey) => ensureConversation(env, user, repo, id, prompt, idempotencyKey);
  const chosen = await providerOptions(env, user, body, task);
  if (chosen.preferredModel) body.preferredModel = chosen.preferredModel;
  const conversationRecord = repo ? await getTaskRecord(env, user.userId, repo, conversationId).catch(() => null) : null;
  try { options.provider = guardProvider(getProvider(env, chosen), turn, chosen.preferredModel, conversationRecord?.rotationNoticeKey || ""); }
  catch { /* handleChat reports the configuration error */ }
  options.callTool = (...args) => {
    if (nearLimit(turn)) { turn.stopped = true; const error = new Error("subrequest_budget_near_limit"); error.code = "subrequest_budget_near_limit"; throw error; }
    return callGithubMcpTool(...args);
  };
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const forwarded = new Request(request.url, { method: "POST", headers, body: JSON.stringify(body) });
  const threadId = taskId || (typeof body.threadId === "string" ? body.threadId : conversationId);
  try {
    const response = await handleChat(forwarded, env, user, options);
    if (response.status >= 400 && threadId && repo) {
      const data = await response.clone().json().catch(() => ({}));
      if (!data.threadId) {
        // Persisted copy and response copy are the same human sentence;
        // the raw code stays in the error field / logs only.
        const reply = humanizeToolError({ code: data.error, message: data.reply || data.message || data.error || "" }).humanMessage;
        const saved = await keepFailedTurn(env, user, repo, threadId, message, reply, null, turnId).catch(() => null);
        return json({ kind: "chat", error: data.error || "chat_failed", message: reply, reply, turnId, threadId, ...(saved ? { task: saved } : {}) }, response.status);
      }
    }
    return response;
  } catch (error) {
    // Single boundary for turn failures: humanize once, persist that exact
    // sentence, return it as the reply. Raw detail goes to the log only.
    const failure = humanizeToolError(error);
    console.error("chat_turn_failed", JSON.stringify({ code: failure.machineCode, detail: String(error?.detail || error?.message || error).slice(0, 300), attemptCount: error?.attemptCount || 0, turnId }));
    const reply = turn.stopped ? budgetMessage(turn) : failure.humanMessage;
    const lastSuccessfulModel = turn.lastSuccessfulModel && options.provider?.lastUsed ? options.provider.lastUsed : null;
    const saved = threadId && repo ? await keepFailedTurn(env, user, repo, threadId, message, reply, lastSuccessfulModel, turnId).catch(() => null) : null;
    return json({
      kind: "chat",
      error: turn.stopped ? "subrequest_budget_near_limit" : failure.machineCode,
      message: reply, reply, turnId,
      ...(lastSuccessfulModel ? { modelUsed: lastSuccessfulModel } : {}),
      ...(saved ? { threadId: saved.taskId, task: saved } : { threadId }),
    }, saved ? 200 : 502);
  }
}

export async function handleChatTurn(request, env, user) {
  const turn = createTurn(env);
  const counted = instrumentEnv(turn, env);
  try {
    return await runTurn(turn, async () => scrubResponse(await runChat(request, counted, user, turn)));
  } finally {
    console.log("turn_subrequests", JSON.stringify({ external: turn.external, internal: turn.internal, externalByKind: turn.externalByKind, internalByKind: turn.internalByKind, limits: turn.limits, modelAttempts: turn.attempts.length, attempts: turn.attempts, timing: turn.timing || null, stoppedEarly: turn.stopped }));
  }
}
