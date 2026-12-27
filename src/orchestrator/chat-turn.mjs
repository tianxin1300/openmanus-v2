// One chat turn: stable conversation record, subrequest budget, honest model signature.
import { handleChat } from "./entry.mjs";
import { readUserSettings } from "./settings.mjs";
import { authorize } from "./principal.mjs";
import { getProvider } from "../providers/index.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { createTaskRecord, getTaskRecord, updateTaskRecord, hasTaskCatalogEntry } from "../workflow/task-store.mjs";
import { json } from "../shared/http.mjs";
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
        lastTurnId: turnId, lastTurnStatus: "pending", createdAt: now, updatedAt: now,
      });
    } catch (error) {
      if (/^task_index_upsert_http_/.test(error instanceof Error ? error.message : String(error))) throw error;
      existing = await getTaskRecord(env, user.userId, repo, id);
      if (!existing || existing.userId !== user.userId || existing.repo !== repo || existing.taskId !== id) throw error;
    }
  }
  const isChatRecord = existing.threadType === "chat" || String(existing.taskId || "").startsWith("chat-");
  // One live turn per conversation: a different turnId arriving while a turn
  // is pending is queued, not started — it must not append its user message,
  // overwrite lastTurnId, or launch a second loop. The caller resends the
  // same turnId after the pending turn finishes and only then is it stored.
  // A pending turn stale for 10+ minutes is treated as crashed and taken over.
  const pendingAgeMs = Date.now() - (Date.parse(existing.updatedAt || "") || 0);
  if (existing.lastTurnStatus === "pending" && existing.lastTurnId && turnId && existing.lastTurnId !== turnId && pendingAgeMs < 10 * 60 * 1000) {
    return { kind: "queued", status: 202, pendingTurnId: existing.lastTurnId };
  }
  if (existing.status === "CANCELLED" && isChatRecord && turnId === existing.cancelledTurnId) {
    return { error: "turn_cancelled", status: 409, message: "这一轮已停止，请重新发送。" };
  }
  const isChatReset = existing.status === "CANCELLED" && isChatRecord && Boolean(turnId) && turnId !== existing.cancelledTurnId;
  if (isChatReset || !(existing.messages || []).some((item) => item?.turnId === turnId && item.role === "user")) {
    const messages = (existing.messages || []).some((item) => item?.turnId === turnId && item.role === "user")
      ? existing.messages : [...(existing.messages || []), userTurn];
    await updateTaskRecord(env, existing, isChatReset ? "CHAT" : null, { messages, instruction: message.slice(0, 140), lastTurnId: turnId, lastTurnStatus: "pending", lastError: null, ...(isChatReset ? { turnReset: true } : {}), updatedAt: now });
  }
  return true;
}

async function keepFailedTurn(env, user, repo, id, message, reply, modelUsed = null, turnId = "") {
  const record = await getTaskRecord(env, user.userId, repo, id);
  if (!record || record.userId !== user.userId || record.repo !== repo) return null;
  const at = new Date().toISOString();
  const messages = [...(record.messages || [])];
  if (!turnId || !messages.some((item) => item?.turnId === turnId && item.role === "user")) messages.push({ role: "user", content: message, at, ...(turnId ? { turnId } : {}), deliveryState: "pending" });
  if (!turnId || !messages.some((item) => item?.turnId === turnId && item.role === "assistant")) messages.push({ role: "assistant", content: reply, kind: "chat", ...(turnId ? { turnId } : {}), deliveryState: "failed", ...(modelUsed ? { modelUsed } : {}), at });
  return updateTaskRecord(env, record, null, { messages, lastTurnId: turnId || null, lastTurnStatus: "failed", lastError: reply, ...(modelUsed ? { modelUsed } : {}), updatedAt: at });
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
  const turnId = typeof body.turnId === "string" && /^[0-9a-f-]{36}$/i.test(body.turnId) ? body.turnId : crypto.randomUUID();
  body.turnId = turnId;
  body.threadId = conversationId;
  body.conversationId = conversationId;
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
      if (!data.threadId) await keepFailedTurn(env, user, repo, threadId, message, "请求失败：" + (data.message || data.error || response.status), null, turnId).catch(() => {});
    }
    return response;
  } catch (error) {
    const reply = turn.stopped ? budgetMessage(turn) : "请求失败：服务处理本轮时出错，消息已保留在本对话中。";
    const lastSuccessfulModel = turn.lastSuccessfulModel && options.provider?.lastUsed ? options.provider.lastUsed : null;
    const saved = threadId && repo ? await keepFailedTurn(env, user, repo, threadId, message, reply, lastSuccessfulModel, turnId).catch(() => null) : null;
    if (!turn.stopped) throw error;
    return json({ kind: "chat", error: "subrequest_budget_near_limit", reply, ...(lastSuccessfulModel ? { modelUsed: lastSuccessfulModel } : {}), ...(saved ? { threadId: saved.taskId, task: saved } : {}) });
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
