import { PROVIDERS, getProvider } from "../providers/index.mjs";
import { parseModelJson } from "../providers/keys.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { bindExecutionContext, deriveCorrelationId, isValidRef } from "../contracts/v1/execution-context.mjs";
import { createTaskRecord, scheduleTask, getTaskRecord, updateTaskRecord, removeTaskIndexEntry } from "../workflow/task-store.mjs";
import { auditFor, registerCorrelationTask } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { json, readJson } from "../shared/http.mjs";
import { sanitizePlan, serverSteps } from "./plan.mjs";
import { normalizeApprovalMode, readUserSettings } from "./settings.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { LONGDOC_CHAT_GUARD_PROMPT, LONGDOC_SYSTEM_RULES, extractLongDocSpec, isLongDocRequest } from "./longdoc.mjs";
import { resolveAncestorContext, buildContinuityPromptBlock, extractPrNumberHint, isChatOrClarify, normalizeAttachments, formatAttachmentSummary } from "./continuity.mjs";
import {
  extractPrReferences,
  resolvePrTargetContext,
  evaluateDeterministicTurn,
  buildClarifyForResult,
  looksLikeDeleteIntent,
} from "./pending-action.mjs";
import { tryFastLaneChat, tryFastLaneWork } from "./fast-lane.mjs";

function actor(user) {
  return {
    tenantId: user.userId,
    userId: user.userId,
    actorId: user.actorId,
    actorType: user.actorType,
    authnMethod: user.authnMethod,
    capabilitySet: [
      "chat:send", "task:create", "task:read", "task:approve", "task:cancel",
      "task:advance", "audit:append", "workflow:schedule", "provider:invoke",
      "github:read", "github:branch:create", "github:file:write", "github:checks:read",
      "github:pr:create", "github:pr:merge",
    ],
  };
}

function authorize(user, capability, resource) {
  return evaluatePolicy({ principal: { ...actor(user), resourceScope: resource }, capability, resource });
}

async function audit(env, task, type, payload) {
  await auditFor(env, task).write(buildEventEnvelope(task, type, payload));
}

async function continueTask(body, env, user, attachments) {
  const access = await githubAppAccess(env, user, body.repo);
  if (!access.ok) return json({ error: access.reason }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: body.repo, resourceId: body.taskId };
  const decision = authorize(user, "chat:send", resource);
  const readDecision = authorize(user, "task:read", resource);
  if (!decision.allowed || !readDecision.allowed) return json({ error: "policy_denied" }, 403);
  const task = await getTaskRecord(env, user.userId, body.repo, body.taskId);
  if (!task || task.userId !== user.userId || task.repo !== body.repo) return json({ error: "task_not_found" }, 404);
  if (["AWAITING_APPROVAL", "DELIVERED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(task.status)) return json({ error: "task_not_active" }, 409);
  const auditDecision = authorize(user, "audit:append", resource);
  const advanceDecision = authorize(user, "task:advance", resource);
  if (!auditDecision.allowed || !advanceDecision.allowed) return json({ error: "policy_denied" }, 403);
  await audit(env, task, "task.message.received", { messageLength: body.message.length, attachmentCount: attachments.length });
  const mergedAttachments = [...(task.attachments || []), ...attachments].slice(-8);
  const next = await updateTaskRecord(env, task, null, {
    messages: [...(task.messages || []), { role: "user", content: body.message + formatAttachmentSummary(attachments) }],
    attachments: mergedAttachments,
  });
  return json({ kind: "work", taskId: task.taskId, status: next.status, accepted: true }, 202);
}

export async function handleChat(request, env, user) {
  const routeStartMs = Date.now();
  const body = await readJson(request);
  if (typeof body.message !== "string" || !body.message.trim()) return json({ error: "message_required" }, 400);
  const parsedAtt = normalizeAttachments(body.attachments);
  if (!parsedAtt.ok) return json({ error: parsedAtt.error }, 400);
  const message = body.message.trim(), repo = typeof body.repo === "string" ? body.repo : "";
  if (body.taskId) return continueTask({ ...body, repo, message }, env, user, parsedAtt.items);

  const requestedThreadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
  const bodyParentId = typeof body.parentTaskId === "string" ? body.parentTaskId.trim() : (typeof body.parent_task_id === "string" ? body.parent_task_id.trim() : "");
  const bodyRootThreadId = typeof body.rootThreadId === "string" ? body.rootThreadId.trim() : "";
  const [userSettings, repoAccess] = await Promise.all([
    readUserSettings(env, user.userId),
    repo ? githubAppAccess(env, user, repo) : Promise.resolve(null),
  ]);
  const preferredProvider = typeof body.preferredProvider === "string" && body.preferredProvider.trim()
    ? body.preferredProvider.trim().toLowerCase()
    : (userSettings.defaultProvider || "");
  const preferredModel = typeof body.preferredModel === "string" && body.preferredModel.trim()
    ? body.preferredModel.trim().slice(0, 120)
    : (userSettings.defaultModel || "");
  if (preferredProvider && !Object.hasOwn(PROVIDERS, preferredProvider)) {
    return json({ error: "provider_unsupported" }, 400);
  }
  const approvalMode = normalizeApprovalMode(body.approvalMode || userSettings.approvalMode || "confirm_each");
  const providerOrder = Array.isArray(userSettings.providerOrder) ? userSettings.providerOrder : undefined;
  const rotateKeysOn429 = typeof userSettings.rotateKeysOn429 === "boolean" ? userSettings.rotateKeysOn429 : true;
  const canPersistChat = Boolean(env?.TASKS && repo && repoAccess?.ok);
  let existingThread = null, requestedWorkTask = null;
  if (requestedThreadId) {
    if (!canPersistChat) return json({ error: "repository_not_allowlisted" }, 403);
    const tRes = { tenantId: user.userId, projectId: repo, resourceId: requestedThreadId };
    if (!authorize(user, "chat:send", tRes).allowed || !authorize(user, "task:read", tRes).allowed) return json({ error: "policy_denied" }, 403);
    const loaded = await getTaskRecord(env, user.userId, repo, requestedThreadId);
    if (!loaded || loaded.userId !== user.userId || loaded.repo !== repo) return json({ error: "thread_not_found" }, 404);
    if (isChatOrClarify(loaded)) existingThread = loaded;
    else requestedWorkTask = loaded;
  }
  let explicitParentTask = null;
  const resolvedParentHintId = bodyParentId || requestedWorkTask?.taskId || "";
  if (resolvedParentHintId && env?.TASKS && repo && canPersistChat) {
    const pLoaded = requestedWorkTask && requestedWorkTask.taskId === resolvedParentHintId
      ? requestedWorkTask
      : await getTaskRecord(env, user.userId, repo, resolvedParentHintId).catch(() => null);
    if (pLoaded && pLoaded.userId === user.userId && pLoaded.repo === repo) explicitParentTask = pLoaded;
  }
  const continuitySeed = existingThread || explicitParentTask || requestedWorkTask || null;
  const continuity = continuitySeed ? await resolveAncestorContext(env, user.userId, repo, continuitySeed) : null;
  const rootThreadId = bodyRootThreadId || continuity?.rootThreadId || existingThread?.taskId || requestedWorkTask?.taskId || null;
  const chatId = existingThread?.correlationId || continuity?.correlationId || crypto.randomUUID();
  const chatTask = { taskId: existingThread?.taskId || ("chat-" + crypto.randomUUID()), userId: user.userId, repo: repo || "chat", correlationId: chatId };
  const resource = { tenantId: user.userId, projectId: repo || "chat", resourceId: chatTask.taskId };
  const decision = authorize(user, "chat:send", resource);
  if (!decision.allowed) return json({ error: "policy_denied", reason: decision.reason }, 403);
  const auditDecision = authorize(user, "audit:append", resource);
  if (!auditDecision.allowed) return json({ error: "policy_denied", reason: auditDecision.reason }, 403);
  await audit(env, chatTask, "chat.message.received", { messageLength: message.length, attachmentCount: parsedAtt.items.length });
  const providerDecision = authorize(user, "provider:invoke", resource);
  if (!providerDecision.allowed) return json({ error: "policy_denied", reason: providerDecision.reason }, 403);

  const prRefs = extractPrReferences(message, repo, continuity?.associatedPrNumbers || []);
  const prSearchNumbers = prRefs.prNumbers.length
    ? prRefs.prNumbers
    : (continuity?.boundPr?.number && !(continuity?.inheritDiff?.length) ? [continuity.boundPr.number] : []);
  const resolvedPrCtx = repo && repoAccess?.ok && prSearchNumbers.length
    ? await resolvePrTargetContext({ env, repo, prNumbers: prSearchNumbers, scope: { user }, continuity })
    : null;

  const provider = getProvider(env, {
    ...(preferredProvider ? { preferredProvider } : {}),
    ...(preferredModel ? { preferredModel } : {}),
    ...(providerOrder ? { providerOrder } : {}),
    rotateKeysOn429,
  });
  const longDocIntent = !looksLikeDeleteIntent(message) && isLongDocRequest(message);
  const userPrompt = message + formatAttachmentSummary(parsedAtt.items);
  const historyMsgs = continuity?.historyMessages?.length ? continuity.historyMessages : formatHistoryMessages(existingThread?.messages);
  const continuityBlock = buildContinuityPromptBlock(continuity, message, resolvedPrCtx);
  const effectivePr = resolvedPrCtx?.pr || continuity?.boundPr || null;
  const effectivePrNums = [...new Set([...(continuity?.associatedPrNumbers || []), ...(resolvedPrCtx?.resolvedPrs || []).map((p) => p.number)])];
  const turnMeta = {
    rootThreadId: rootThreadId || chatTask.taskId,
    parentTaskId: existingThread?.parentTaskId || explicitParentTask?.taskId || continuity?.ancestorTaskId || null,
    lastWorkTaskId: continuity?.ancestorTaskId || null,
    boundBranch: resolvedPrCtx?.branch || continuity?.boundBranch || null,
    boundPr: effectivePr,
    branchState: resolvedPrCtx?.merged ? "merged_main" : (continuity?.branchState || "none"),
    inheritBranch: resolvedPrCtx?.merged ? null : (continuity?.inheritBranch || resolvedPrCtx?.branch || null),
    inheritHeadSha: continuity?.inheritHeadSha || null,
    inheritDiff: (continuity?.inheritDiff?.length ? continuity.inheritDiff : (resolvedPrCtx?.files || [])),
    inheritPr: effectivePr,
    associatedPrNumbers: effectivePrNums,
  };
  const boundPayload = { rootThreadId: turnMeta.rootThreadId, parentTaskId: turnMeta.parentTaskId, lastWorkTaskId: turnMeta.lastWorkTaskId, boundBranch: turnMeta.boundBranch, boundPr: turnMeta.boundPr, branchState: turnMeta.branchState, associatedPrNumbers: turnMeta.associatedPrNumbers };

  const contextMs = Date.now() - routeStartMs;
  const activePendingAction = continuity?.pendingAction || existingThread?.pendingAction || null;
  const detTurn = evaluateDeterministicTurn({
    activePendingAction,
    message,
    repo,
    continuity,
    resolvedPrCtx,
    hasPrRef: prRefs.prNumbers.length > 0,
  });
  if (detTurn?.matched) {
    if (detTurn.decision === "cancel") {
      const saved = await persistChatTurn({ env, user, repo, chatTask, existingThread, instruction: message, userPrompt, reply: detTurn.reply, kind: "chat", attachments: parsedAtt.items, modelUsed: null, canPersistChat, turnMeta: { ...turnMeta, pendingAction: null } });
      return json({ kind: "chat", reply: detTurn.reply, pendingAction: null, pendingActionCleared: true, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
    }
    if (detTurn.decision === "clarify") {
      const saved = await persistChatTurn({ env, user, repo, chatTask, existingThread, instruction: message, userPrompt, reply: detTurn.question, kind: "clarify", attachments: parsedAtt.items, modelUsed: null, canPersistChat, turnMeta: { ...turnMeta, pendingAction: detTurn.pendingAction } });
      return json({ kind: "clarify", reply: detTurn.question, question: detTurn.question, pendingAction: detTurn.pendingAction, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
    }
    if (detTurn.decision === "execute") {
      if (!repo) return json({ kind: "clarify", reply: "请先选择要操作的目标仓库，再继续执行这项改动。", question: "请先选择要操作的目标仓库，再继续执行这项改动。" });
      if (existingThread) await updateTaskRecord(env, existingThread, null, { pendingAction: null }).catch(() => {});
      if (detTurn.auditType !== null) {
        await audit(env, chatTask, "pending_action.resolved", {
          actionType: detTurn.resolvedAction?.actionType || null,
          targetPaths: detTurn.resolvedAction?.targetPaths || [],
          prNumber: detTurn.resolvedAction?.prNumber || null,
        });
      }
      return startTask(detTurn.instruction || message, repo, env, user, provider, {
        preferredProvider, preferredModel, providerOrder, rotateKeysOn429, approvalMode,
        attachments: parsedAtt.items, priorThread: existingThread,
        parentTaskId: resolvedParentHintId || existingThread?.taskId || null,
        rootThreadId: turnMeta.rootThreadId,
        ref: typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : "",
        resolvedAction: detTurn.resolvedAction,
        resolvedPrCtx,
        skipReplayHistory: Boolean(detTurn.skipReplayHistory),
        pendingActionCleared: Boolean(detTurn.clearPendingAction),
        fastLane: detTurn.resolvedAction?.actionType || "deterministic",
        routeStartMs,
      });
    }
  }

  const fastChat = await tryFastLaneChat({ env, user, repo, message, continuity, resolvedPrCtx, routeStartMs, contextMs });
  if (fastChat?.matched) {
    const saved = await persistChatTurn({ env, user, repo, chatTask, existingThread, instruction: message, userPrompt, reply: fastChat.reply, kind: "chat", attachments: parsedAtt.items, modelUsed: null, canPersistChat, turnMeta: { ...turnMeta, pendingAction: null } });
    return json({ kind: "chat", reply: fastChat.reply, fastLane: fastChat.fastLane, timings: fastChat.timings, modelUsed: null, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
  }
  const fastWork = repo ? tryFastLaneWork({ message, continuity, resolvedPrCtx }) : null;
  if (fastWork?.kind === "work") {
    if (existingThread?.pendingAction) await updateTaskRecord(env, existingThread, null, { pendingAction: null }).catch(() => {});
    return startTask(fastWork.instruction, repo, env, user, provider, {
      preferredProvider, preferredModel, providerOrder, rotateKeysOn429, approvalMode,
      attachments: parsedAtt.items, priorThread: existingThread,
      parentTaskId: resolvedParentHintId || existingThread?.taskId || null,
      rootThreadId: turnMeta.rootThreadId,
      ref: typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : "",
      resolvedAction: fastWork.resolvedAction,
      resolvedPrCtx,
      skipReplayHistory: true,
      fastLane: fastWork.fastLane,
      routeStartMs,
      pendingActionCleared: Boolean(existingThread?.pendingAction),
    });
  }

  const classifierSystem = "Classify the user's intent strictly by semantics. Return JSON only: {kind:'chat'|'work'|'clarify',reply?:string,question?:string}. Choose 'chat' for questions, explanations, summaries, code review discussion, or casual conversation that should NOT modify the repository. Choose 'work' ONLY when the user explicitly requests creating, modifying, fixing, deleting, or deploying repository code/docs/tests/config with clear scope, OR when the user requests a long-form document/article/novel/paper/report whose output is expected to be long (write it as .md file(s) on the task branch and reply in chat only with a concise summary plus the file entry; keep short answers in 'chat'). Choose 'clarify' when intent or target scope is ambiguous or incomplete; provide a concise clarifying question in question (never assume or start modifying files). For 'chat', include a clear Markdown answer in reply." + (continuityBlock ? "\n\n" + continuityBlock : "") + (longDocIntent ? "\n\n" + LONGDOC_SYSTEM_RULES : "");
  const output = await provider.complete([{ role: "system", content: classifierSystem }, ...historyMsgs, { role: "user", content: userPrompt }]);
  let result;
  try { result = parseModelJson(output); } catch { throw new Error("provider_invalid_classification_json"); }
  if (longDocIntent && (!result || result.kind === "chat")) result = { ...(result || {}), kind: "work" };
  let modelUsed = provider.lastUsed || { provider: provider.provider, model: provider.model };
  if (result.kind === "clarify") {
    const question = typeof result.question === "string" && result.question.trim() ? result.question.trim() : (typeof result.reply === "string" && result.reply.trim() ? result.reply.trim() : "请明确说明你要修改的目标文件、具体改动内容，或你希望先只做分析还是直接执行改动？");
    const pendingAction = buildClarifyForResult({ message, question, repo, continuity, resolvedPrCtx });
    const saved = await persistChatTurn({ env, user, repo, chatTask, existingThread, instruction: message, userPrompt, reply: question, kind: "clarify", attachments: parsedAtt.items, modelUsed, canPersistChat, turnMeta: { ...turnMeta, pendingAction } });
    return json({ kind: "clarify", reply: question, question, pendingAction, modelUsed, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
  }
  if (result.kind !== "work") {
    let reply = typeof result.reply === "string" ? result.reply.trim() : "";
    if (!reply) {
      reply = await provider.complete([{ role: "system", content: (longDocIntent ? LONGDOC_CHAT_GUARD_PROMPT : "You are a concise engineering assistant. Keep short answers directly in chat with clear Markdown, fenced code blocks, and inline code where helpful.") + (continuityBlock ? "\n\n" + continuityBlock : "") }, ...historyMsgs, { role: "user", content: userPrompt }]);
      modelUsed = provider.lastUsed || modelUsed;
    }
    const saved = await persistChatTurn({ env, user, repo, chatTask, existingThread, instruction: message, userPrompt, reply, kind: "chat", attachments: parsedAtt.items, modelUsed, canPersistChat, turnMeta: { ...turnMeta, pendingAction: null } });
    return json({ kind: "chat", reply, modelUsed, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
  }
  if (!repo) return json({ kind: "clarify", reply: "请先选择要操作的目标仓库，再继续执行这项改动。", question: "请先选择要操作的目标仓库，再继续执行这项改动。", modelUsed });
  if (existingThread?.pendingAction) {
    await updateTaskRecord(env, existingThread, null, { pendingAction: null }).catch(() => {});
  }
  return startTask(message, repo, env, user, provider, {
    preferredProvider, preferredModel, providerOrder, rotateKeysOn429, approvalMode,
    attachments: parsedAtt.items, priorThread: existingThread,
    parentTaskId: resolvedParentHintId || existingThread?.taskId || null,
    rootThreadId: turnMeta.rootThreadId,
    ref: typeof body.ref === "string" && body.ref.trim() ? body.ref.trim() : "",
    resolvedPrCtx,
    routeStartMs,
    pendingActionCleared: Boolean(existingThread?.pendingAction),
  });
}

function formatHistoryMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) return [];
  const picked = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 0 && picked.length < 12; i--) {
    const m = messages[i];
    if (!m || typeof m.content !== "string" || !m.content.trim()) continue;
    const content = m.content.slice(0, 4000);
    if (chars + content.length > 24000) break;
    chars += content.length;
    picked.unshift({ role: m.role === "assistant" ? "assistant" : "user", content });
  }
  return picked;
}

function formatConversationContext(messages) {
  const hist = formatHistoryMessages(messages);
  if (!hist.length) return "";
  return "\n\nPrior conversation context:\n" + hist.map((m) => (m.role === "assistant" ? "Assistant: " : "User: ") + m.content).join("\n");
}

async function persistChatTurn({ env, user, repo, chatTask, existingThread, instruction, userPrompt, reply, kind, attachments, modelUsed, canPersistChat, turnMeta = {} }) {
  if (!canPersistChat) return null;
  const now = new Date().toISOString();
  const nextTurns = [{ role: "user", content: userPrompt, at: now }, { role: "assistant", content: reply, kind, modelUsed, at: now }];
  const metaPatch = {
    rootThreadId: turnMeta.rootThreadId || existingThread?.rootThreadId || chatTask.taskId,
    ...(turnMeta.lastWorkTaskId ? { lastWorkTaskId: turnMeta.lastWorkTaskId } : {}),
    ...(turnMeta.boundBranch ? { boundBranch: turnMeta.boundBranch } : {}),
    ...(turnMeta.boundPr ? { boundPr: turnMeta.boundPr } : {}),
    branchState: turnMeta.branchState || "none",
    ...(turnMeta.inheritBranch ? { inheritBranch: turnMeta.inheritBranch } : {}),
    ...(turnMeta.inheritHeadSha ? { inheritHeadSha: turnMeta.inheritHeadSha } : {}),
    ...(Array.isArray(turnMeta.inheritDiff) && turnMeta.inheritDiff.length ? { inheritDiff: turnMeta.inheritDiff } : {}),
    ...(turnMeta.inheritPr ? { inheritPr: turnMeta.inheritPr } : {}),
    ...(Array.isArray(turnMeta.associatedPrNumbers) && turnMeta.associatedPrNumbers.length ? { associatedPrNumbers: turnMeta.associatedPrNumbers } : {}),
    ...(Object.hasOwn(turnMeta, "pendingAction") ? { pendingAction: turnMeta.pendingAction } : {}),
  };
  if (existingThread) {
    const mergedAtt = [...(existingThread.attachments || []), ...attachments].slice(-8);
    return updateTaskRecord(env, existingThread, null, { messages: [...(existingThread.messages || []), ...nextTurns], attachments: mergedAtt, modelUsed, ...metaPatch, updatedAt: now });
  }
  return createTaskRecord(env, {
    taskId: chatTask.taskId, parentTaskId: turnMeta.parentTaskId ?? null, threadType: "chat", userId: user.userId, repo, ref: turnMeta.boundBranch || "main",
    correlationId: chatTask.correlationId, status: "CHAT", version: 1, instruction: instruction.slice(0, 140),
    messages: nextTurns, attachments, steps: [], diff: [], branch: null, pr: null, error: null, modelUsed, ...metaPatch, createdAt: now, updatedAt: now,
  });
}

export async function startTask(instruction, repo, env, user, provider, options = {}) {
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason }, access.status || 403);
  const id = crypto.randomUUID().replace(/-/g, "");
  const priorThread = options.priorThread || null;
  let parentTask = null;
  const requestedParentId = options.parentTaskId || null;
  if (requestedParentId) {
    parentTask = await getTaskRecord(env, user.userId, repo, requestedParentId);
    if (!parentTask || parentTask.userId !== user.userId || parentTask.repo !== repo) {
      return json({ error: "parent_task_not_found" }, 404);
    }
  }
  const seedForChain = parentTask || priorThread || null;
  const continuity = seedForChain ? await resolveAncestorContext(env, user.userId, repo, seedForChain) : null;
  const resolvedPrCtx = options.resolvedPrCtx || null;
  const resolvedAction = options.resolvedAction || null;
  const skipReplayHistory = Boolean(options.skipReplayHistory);
  const inheritBranch = resolvedPrCtx?.merged ? null : (continuity?.inheritBranch || resolvedPrCtx?.branch || null);
  const branchState = resolvedPrCtx?.merged ? "merged_main" : (continuity?.branchState || (resolvedPrCtx?.branch ? "unmerged_branch" : "none"));
  const preferredPrNumber = resolvedAction?.prNumber || resolvedPrCtx?.pr?.number || extractPrNumberHint(instruction, continuity?.associatedPrNumbers || []);
  const ref = branchState === "merged_main" ? "main" : (typeof options.ref === "string" && options.ref.trim() && options.ref.trim() !== "main" ? options.ref.trim() : (inheritBranch || continuity?.resolvedRef || "main"));
  if (!isValidRef(ref)) return json({ error: "invalid_ref" }, 400);
  const parentTaskId = parentTask ? parentTask.taskId : (priorThread?.taskId || null);
  const rootThreadId = options.rootThreadId || continuity?.rootThreadId || priorThread?.rootThreadId || priorThread?.taskId || id;
  const correlationId = priorThread?.correlationId || continuity?.correlationId || deriveCorrelationId({ taskId: id, parentTask });
  const priorMessages = continuity?.historyMessages?.length ? continuity.historyMessages : (Array.isArray(priorThread?.messages) ? priorThread.messages : (Array.isArray(parentTask?.messages) ? parentTask.messages : []));
  const priorAttachments = Array.isArray(priorThread?.attachments) ? priorThread.attachments : (Array.isArray(parentTask?.attachments) ? parentTask.attachments : []);
  const newAttachments = Array.isArray(options.attachments) ? options.attachments : [];
  const attachments = [...priorAttachments, ...newAttachments].slice(-8);
  const isDeleteTask = resolvedAction?.actionType === "delete_file" || looksLikeDeleteIntent(instruction);
  const longDocSpec = isDeleteTask ? { enabled: false } : extractLongDocSpec(instruction, attachments, id);
  const userTurnContent = instruction + formatAttachmentSummary(newAttachments);
  const effectiveDiff = continuity?.inheritDiff?.length ? continuity.inheritDiff : (resolvedPrCtx?.files || []);
  const effectivePr = continuity?.boundPr || resolvedPrCtx?.pr || null;
  const effectivePrNums = [...new Set([...(continuity?.associatedPrNumbers || []), ...(resolvedPrCtx?.resolvedPrs || []).map((p) => p.number)])];
  const task = {
    taskId: id,
    threadType: "work",
    userId: user.userId,
    repo,
    ref,
    parentTaskId,
    correlationId,
    auditState: "complete",
    status: "RECEIVED",
    version: 1,
    instruction,
    messages: [...priorMessages, { role: "user", content: userTurnContent, at: new Date().toISOString() }],
    turnMessageStartIndex: priorMessages.length,
    ...(skipReplayHistory ? { skipReplayHistory: true } : {}),
    ...(resolvedAction ? { resolvedAction } : {}),
    attachments,
    ...(priorThread?.taskId ? { upgradedFromThreadId: priorThread.taskId } : {}),
    ...(priorThread?.customTitle ? { customTitle: priorThread.customTitle } : {}),
    ...(priorThread?.pinned ? { pinned: true } : {}),
    ...(Array.isArray(priorThread?.enabledPlugins) && priorThread.enabledPlugins.length ? { enabledPlugins: priorThread.enabledPlugins } : {}),
    preferredProvider: options.preferredProvider || null,
    preferredModel: options.preferredModel || null,
    providerOrder: Array.isArray(options.providerOrder) ? options.providerOrder : null,
    rotateKeysOn429: typeof options.rotateKeysOn429 === "boolean" ? options.rotateKeysOn429 : true,
    ...(longDocSpec.enabled ? { longDoc: longDocSpec } : {}),
    rootThreadId, branchState,
    ...(continuity?.ancestorTaskId ? { lastWorkTaskId: continuity.ancestorTaskId } : {}),
    ...(continuity?.boundBranch || resolvedPrCtx?.branch ? { boundBranch: continuity?.boundBranch || resolvedPrCtx?.branch } : {}),
    ...(effectivePr ? { boundPr: effectivePr } : {}),
    ...(preferredPrNumber ? { preferredPrNumber } : {}),
    ...(effectivePrNums.length ? { associatedPrNumbers: effectivePrNums } : {}),
    ...(inheritBranch ? { inheritBranch } : {}),
    ...(continuity?.inheritHeadSha ? { inheritHeadSha: continuity.inheritHeadSha } : {}),
    ...(effectiveDiff.length ? { inheritDiff: effectiveDiff } : {}),
    ...(effectivePr ? { inheritPr: effectivePr } : {}),
    ...(continuity?.mergedFromPr || resolvedPrCtx?.merged ? { mergedFromPr: continuity?.mergedFromPr || effectivePr } : {}),
    ...(continuity?.mergedFromSha || resolvedPrCtx?.mergeSha ? { mergedFromSha: continuity?.mergedFromSha || resolvedPrCtx?.mergeSha } : {}),
    approvalMode: normalizeApprovalMode(options.approvalMode || "confirm_each"),
    steps: [],
    diff: [],
    branch: null,
    pr: null,
    error: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const resource = { tenantId: user.userId, projectId: repo, resourceId: id };
  const decision = authorize(user, "task:create", resource);
  if (!decision.allowed) return json({ error: "policy_denied", reason: decision.reason }, 403);
  task.executionContext = bindExecutionContext({
    principal: actor(user),
    task: { projectId: repo, ref, taskId: id, parentTaskId, correlationId: task.correlationId, operation: "task.create" },
    authorization: { policyDecisionId: crypto.randomUUID(), capabilitySet: actor(user).capabilitySet, resourceScope: resource },
    control: { deadline: new Date(Date.now() + 900000).toISOString(), budget: { maxModelCalls: 16 }, idempotencyKey: crypto.randomUUID() },
    evidence: { traceId: crypto.randomUUID(), eventId: crypto.randomUUID(), evidenceRefs: [] },
  });
  const bindCheck = assertPolicyBinding({
    context: task.executionContext,
    policyDecision: decision,
    scope: { principal: user.userId, repo, ref, task: id },
  });
  if (!bindCheck.ok) return json({ error: "policy_denied", reason: bindCheck.reason }, 403);
  const auditDecision = authorize(user, "audit:append", resource);
  if (!auditDecision.allowed) return json({ error: "policy_denied", reason: auditDecision.reason }, 403);
  try {
    await audit(env, task, "task.received", { repo, ref, contextVersion: "v1", attachmentCount: attachments.length });
  } catch {
    return json({ error: "audit_unavailable", message: "审计写入失败，任务未创建。" }, 503);
  }
  const providerDecision = authorize(user, "provider:invoke", resource);
  if (!providerDecision.allowed) return json({ error: "policy_denied", reason: providerDecision.reason }, 403);
  let modelSteps;
  if (resolvedAction?.actionType === "delete_file" && Array.isArray(resolvedAction.targetPaths) && resolvedAction.targetPaths.length) {
    modelSteps = [{ id: "delete-target-files", title: "删除目标文件：" + resolvedAction.targetPaths.join("、"), status: "pending", source: "model" }];
  } else if (resolvedAction?.actionType === "patch_file" && Array.isArray(resolvedAction.targetPaths) && resolvedAction.targetPaths.length) {
    modelSteps = [{ id: "patch-target-files", title: "精确修改文件：" + resolvedAction.targetPaths.join("、"), status: "pending", source: "model" }];
  } else {
    const planMessages = [
      { role: "system", content: "Return JSON {steps:[{id,title}]} using lowercase hyphenated slug ids (e.g. add-smoke-note). Make a concrete ordered implementation plan for FILE MODIFICATIONS ONLY. Every step must create, modify, or delete repository files. Never include branch creation, test-running, verification, CI, PR, approval, merge, or deployment steps — the server executes those deterministically." + (continuity ? "\n\n" + buildContinuityPromptBlock(continuity, instruction, resolvedPrCtx) : "") + (longDocSpec.enabled ? "\n\n" + LONGDOC_SYSTEM_RULES : "") },
      { role: "user", content: instruction + (skipReplayHistory ? "" : formatConversationContext(priorMessages)) + formatAttachmentSummary(attachments) },
    ];
    const plan = parseModelJson(await provider.complete(planMessages));
    try {
      modelSteps = sanitizePlan(plan);
    } catch (err) {
      if (!String(err?.message || "").startsWith("model_plan_has_no_usable_steps:")) throw err;
      const retryPlan = parseModelJson(await provider.complete([
        ...planMessages,
        { role: "user", content: "Your previous plan only included server-owned workflow steps (branch, verification, PR, approval, or deploy). Return 1 to 3 concrete file-change steps only." },
      ], { switchProviderOrKey: true }));
      try {
        modelSteps = sanitizePlan(retryPlan);
      } catch {
        modelSteps = [{ id: "apply-file-changes", title: "修改目标文件", status: "pending", source: "model" }];
      }
    }
  }
  task.steps = serverSteps(modelSteps);
  const routeMs = options.routeStartMs ? Math.max(0, Date.now() - options.routeStartMs) : null;
  task.timings = { ...(options.fastLane ? { fastLane: options.fastLane } : {}), ...(routeMs !== null ? { routeMs } : {}) };
  try {
    await audit(env, task, "task.context_bound", { repo, ref, contextVersion: "v1", modelStepCount: task.steps.filter((s) => s.source === "model").length });
  } catch {
    return json({ error: "audit_unavailable", message: "审计写入失败，任务未创建。" }, 503);
  }
  await Promise.all([
    createTaskRecord(env, task),
    registerCorrelationTask(env, task),
    ...(priorThread?.taskId ? [
      updateTaskRecord(env, priorThread, null, { upgradedToTaskId: id, pendingAction: null }).catch(() => {}),
      removeTaskIndexEntry(env, user.userId, repo, priorThread.taskId),
    ] : []),
  ]);
  const advanceDecision = authorize(user, "task:advance", resource);
  if (!advanceDecision.allowed) return json({ error: "policy_denied", reason: advanceDecision.reason }, 403);
  const modelUsed = resolvedAction ? null : (provider.lastUsed || { provider: provider.provider, model: provider.model });
  const bound = await updateTaskRecord(env, task, "CONTEXT_BOUND", {
    steps: task.steps,
    timings: task.timings,
    modelUsed,
    modelHistory: modelUsed ? [modelUsed] : [],
  });
  const auditScheduleDecision = authorize(user, "audit:append", resource);
  if (!auditScheduleDecision.allowed) return json({ error: "policy_denied", reason: auditScheduleDecision.reason }, 403);
  try {
    await audit(env, bound, "task.execution.scheduled", {});
  } catch {
    return json({ error: "audit_unavailable", message: "调度前审计写入失败，已停止调度。" }, 503);
  }
  const scheduleDecision = authorize(user, "workflow:schedule", resource);
  if (!scheduleDecision.allowed) return json({ error: "policy_denied", reason: scheduleDecision.reason }, 403);
  await scheduleTask(env, bound);
  return json({ kind: "work", taskId: id, threadId: rootThreadId, rootThreadId, parentTaskId, lastWorkTaskId: continuity?.ancestorTaskId || null, correlationId, ref, branchState, boundBranch: task.boundBranch || null, boundPr: effectivePr, preferredPrNumber, status: "CONTEXT_BOUND", steps: task.steps, timings: task.timings, modelUsed, ...(options.pendingActionCleared ? { pendingActionCleared: true } : {}), ...(resolvedAction ? { resolvedAction } : {}), ...(priorThread?.taskId ? { upgradedFromThreadId: priorThread.taskId } : {}) }, 202);
}
