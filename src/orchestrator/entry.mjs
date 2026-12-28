import { PROVIDERS, getProvider, isTaskLikeMessage } from "../providers/index.mjs";
import { parseModelJson } from "../providers/keys.mjs";
import { assertPolicyBinding } from "../policy/index.mjs";
import { actor, authorize } from "./principal.mjs";
import { bindExecutionContext, deriveCorrelationId, isValidRef } from "../contracts/v1/execution-context.mjs";
import { createTaskRecord, scheduleTask, getTaskRecord, updateTaskRecord, removeTaskIndexEntry, appendTaskEvents } from "../workflow/task-store.mjs";
import { auditFor, registerCorrelationTask } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { json, readJson } from "../shared/http.mjs";
import { sanitizePlan, serverSteps } from "./plan.mjs";
import { normalizeApprovalMode, readUserSettings } from "./settings.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { LONGDOC_SYSTEM_RULES, extractLongDocSpec } from "./longdoc.mjs";
import { resolveAncestorContext, buildContinuityPromptBlock, extractPrNumberHint, isChatOrClarify, normalizeAttachments, formatAttachmentSummary } from "./continuity.mjs";
import { extractPrReferences, resolvePrTargetContext, looksLikeDeleteIntent, isApprovalPending, AWAITING_APPROVAL_REPLY } from "./pending-action.mjs";
import { buildChatTurn, enqueueChatTurn, isTaskIntentMessage } from "./chat-loop-runner.mjs";
import { createDeltaQueue } from "./delta-queue.mjs";
import { parseExplicitExecIntent } from "./explicit-exec-intent.mjs";
import { completeWithStepHeartbeat } from "./step-heartbeat.mjs";
import { handleRunningTaskMessage } from "./running-message.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs";
import { resolveLiveBoundBranch } from "./branch-fallback.mjs"; import { humanizeToolNamesInText } from "./write-report.mjs";

async function audit(env, task, type, payload) {
  await auditFor(env, task).write(buildEventEnvelope(task, type, payload));
}

async function continueTask(body, env, user, attachments, options = {}) {
  return handleRunningTaskMessage(body, env, user, attachments, options);
}

export async function handleChat(request, env, user, options = {}) {
  const routeStartMs = Date.now();
  const body = await readJson(request);
  if (typeof body.message !== "string" || !body.message.trim()) return json({ error: "message_required" }, 400);
  const parsedAtt = normalizeAttachments(body.attachments);
  if (!parsedAtt.ok) return json({ error: parsedAtt.error }, 400);
  const message = body.message.trim(), repo = typeof body.repo === "string" ? body.repo : "";
  if (!repo) { const denied = !authorize(user, "chat:send", { tenantId: user.userId, projectId: "chat", resourceId: "chat" }).allowed; return json(denied ? { error: "policy_denied" } : { error: "repo_required", message: "选择目标仓库后才能创建可持久化对话。" }, denied ? 403 : 400); }
  if (!env?.TASKS && user.actorType !== "service") return json({ error: "task_storage_unavailable", message: "对话持久化存储不可用，本轮未调用模型。" }, 503);
  if (body.taskId) {
    const tCheck = await getTaskRecord(env, user.userId, repo, body.taskId).catch(() => null);
    if (!tCheck || !["DELIVERED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT", "PARTIALLY_DELIVERED", "EXPIRED"].includes(tCheck.status)) return continueTask({ ...body, repo, message }, env, user, parsedAtt.items, options);
  }

  const requestedThreadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
  const bodyParentId = typeof body.parentTaskId === "string" ? body.parentTaskId.trim() : (typeof body.parent_task_id === "string" ? body.parent_task_id.trim() : "");
  const userSettings = await readUserSettings(env, user.userId);
  const preferredProvider = (typeof body.preferredProvider === "string" && body.preferredProvider.trim()) ? body.preferredProvider.trim().toLowerCase() : (userSettings.defaultProvider || "");
  const preferredModel = (typeof body.preferredModel === "string" && body.preferredModel.trim()) ? body.preferredModel.trim().slice(0, 120) : (userSettings.defaultModel || "");
  if (preferredProvider && !Object.hasOwn(PROVIDERS, preferredProvider)) return json({ error: "provider_unsupported" }, 400);
  const providerOrder = Array.isArray(userSettings.providerOrder) ? userSettings.providerOrder : undefined;
  const rotateKeysOn429 = typeof userSettings.rotateKeysOn429 === "boolean" ? userSettings.rotateKeysOn429 : true;
  const canPersistChat = Boolean(env?.TASKS && repo);
  let existingThread = null, requestedWorkTask = null, canonicalThread = null;
  if (requestedThreadId) {
    if (!canPersistChat) return json({ error: "repository_not_allowlisted" }, 403);
    const tRes = { tenantId: user.userId, projectId: repo, resourceId: requestedThreadId };
    if (!authorize(user, "chat:send", tRes).allowed || !authorize(user, "task:read", tRes).allowed) {
      return json({ error: "policy_denied", message: "当前账号没有在此仓库执行这项操作的权限，任务未被修改。" }, 403);
    }
    if (/^chat-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedThreadId) && typeof options.ensureConversation === "function") {
      const ensured = await options.ensureConversation(requestedThreadId, message, body.turnId);
      if (ensured?.kind === "queued") return json({ kind: "queued", queued: true, threadId: requestedThreadId, turnId: body.turnId || null, pendingTurnId: ensured.pendingTurnId || null, reply: "还在跑，你这条已排队，跑完接着回。" }, 202);
      if (ensured?.kind === "complete") return json({ kind: "chat", deduplicated: true, threadId: requestedThreadId, turnId: body.turnId || null, reply: ensured.reply, modelUsed: ensured.record?.modelUsed || null, task: ensured.record });
      if (ensured !== true) return json({ error: ensured?.error || "policy_denied" }, ensured?.status || 403);
    }
    const loaded = await getTaskRecord(env, user.userId, repo, requestedThreadId);
    if (!loaded || loaded.userId !== user.userId || loaded.repo !== repo) return json({ error: "thread_not_found" }, 404);
    if (isChatOrClarify(loaded)) existingThread = loaded;
    else requestedWorkTask = loaded;
  }
  canonicalThread = existingThread || requestedWorkTask;
  if (canonicalThread?.conversationThreadId && canonicalThread.conversationThreadId !== canonicalThread.taskId) {
    const rootId = canonicalThread.conversationThreadId;
    const scope = { tenantId: user.userId, projectId: repo, resourceId: rootId };
    if (!authorize(user, "chat:send", scope).allowed || !authorize(user, "task:read", scope).allowed) return json({ error: "policy_denied" }, 403);
    const root = await getTaskRecord(env, user.userId, repo, rootId);
    if (!root || root.userId !== user.userId || root.repo !== repo) return json({ error: "thread_not_found" }, 404);
    canonicalThread = root;
  }
  let explicitParentTask = null;
  const resolvedParentHintId = bodyParentId || canonicalThread?.latestTaskId || requestedWorkTask?.taskId || "";
  if (resolvedParentHintId && env?.TASKS && repo && canPersistChat) {
    const pLoaded = requestedWorkTask && requestedWorkTask.taskId === resolvedParentHintId
      ? requestedWorkTask
      : await getTaskRecord(env, user.userId, repo, resolvedParentHintId).catch(() => null);
    if (pLoaded && pLoaded.userId === user.userId && pLoaded.repo === repo) explicitParentTask = pLoaded;
  }
  if (!canonicalThread && explicitParentTask) {
    const id = explicitParentTask.conversationThreadId || explicitParentTask.taskId;
    const scope = { tenantId: user.userId, projectId: repo, resourceId: id };
    if (!authorize(user, "chat:send", scope).allowed || !authorize(user, "task:read", scope).allowed) return json({ error: "policy_denied" }, 403);
    const root = id === explicitParentTask.taskId ? explicitParentTask : await getTaskRecord(env, user.userId, repo, id);
    if (!root || root.userId !== user.userId || root.repo !== repo) return json({ error: "thread_not_found" }, 404);
    canonicalThread = root;
  }

  if (canonicalThread && body.turnId) canonicalThread = { ...canonicalThread, lastTurnId: body.turnId };
  const continuitySeed = explicitParentTask || existingThread || requestedWorkTask || null;
  const continuity = continuitySeed ? await resolveAncestorContext(env, user.userId, repo, continuitySeed) : null;
  const rootThreadId = continuity?.rootThreadId || canonicalThread?.rootThreadId || canonicalThread?.taskId || null;
  const chatId = canonicalThread?.correlationId || continuity?.correlationId || crypto.randomUUID();
  const chatTask = { taskId: canonicalThread?.taskId || ("chat-" + crypto.randomUUID()), userId: user.userId, repo: repo || "chat", correlationId: chatId, lastTurnId: body.turnId || canonicalThread?.lastTurnId || null };
  const resource = { tenantId: user.userId, projectId: repo || "chat", resourceId: chatTask.taskId };

  if (!authorize(user, "chat:send", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有创建或推进这项任务的权限。" }, 403);
  if (!authorize(user, "audit:append", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有写入必要审计记录的权限，任务未启动。" }, 403);
  await audit(env, chatTask, "chat.message.received", { messageLength: message.length, attachmentCount: parsedAtt.items.length });
  if (!authorize(user, "provider:invoke", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有使用所选模型供应商的权限，请检查账户连接和授权。" }, 403);

  let repoAccess = null;
  if (repo) {
    repoAccess = await githubAppAccess(env, user, repo);
    if (!repoAccess?.ok) {
      return json({ error: repoAccess?.reason || "repository_not_allowlisted", message: repoAccess?.message || "GitHub App 仓库授权校验未通过。" }, repoAccess?.status || 403);
    }
  }
  const prRefs = extractPrReferences(message, repo, continuity?.associatedPrNumbers || []);
  const prSearchNumbers = prRefs.prNumbers.length ? prRefs.prNumbers : (continuity?.boundPr?.number && !(continuity?.inheritDiff?.length) ? [continuity.boundPr.number] : []);
  const resolvedPrCtx = repo && prSearchNumbers.length
    ? await resolvePrTargetContext({ env, repo, prNumbers: prSearchNumbers, scope: { user }, continuity })
    : null;

  let provider = options.provider || null;
  if (!provider) {
    try {
      provider = getProvider(env, {
        ...(preferredProvider ? { preferredProvider } : {}),
        ...(preferredModel ? { preferredModel } : {}),
        ...(providerOrder ? { providerOrder } : {}),
        rotateKeysOn429,
        taskMode: isTaskLikeMessage(message),
      });
    } catch (error) {
      // Explicit commands/write batches synthesize server-side with zero
      // model calls, so a missing/dead provider must not block the card.
      if (!parseExplicitExecIntent(message)) throw error;
    }
  }
  const userPrompt = message + formatAttachmentSummary(parsedAtt.items);
  const historySource = continuity?.historyMessages?.length ? continuity.historyMessages : (canonicalThread?.messages || []);
  const historyMsgs = formatHistoryMessages(historySource.filter((item) => !body.turnId || item?.turnId !== body.turnId));
  let continuityBlock = buildContinuityPromptBlock(continuity, message, resolvedPrCtx);
  const effectivePr = resolvedPrCtx?.pr || continuity?.boundPr || null;
  const effectivePrNums = [...new Set([...(continuity?.associatedPrNumbers || []), ...(resolvedPrCtx?.resolvedPrs || []).map((p) => p.number)])];
  const candidateBoundBranch = resolvedPrCtx?.branch || continuity?.boundBranch || canonicalThread?.branch || canonicalThread?.boundBranch || chatTask?.branch || null;
  const liveBranch = repo && candidateBoundBranch && candidateBoundBranch !== "main"
    ? await resolveLiveBoundBranch({
        env, repo, boundBranch: candidateBoundBranch,
        prMerged: Boolean(resolvedPrCtx?.merged || effectivePr?.merged),
        scope: { user },
        ...(options.getBranchImpl ? { getBranchImpl: options.getBranchImpl } : {}),
      })
    : { branch: candidateBoundBranch || "main", fellBack: false, reason: null, notice: null };
  const branchFallbackNotice = liveBranch.fellBack ? liveBranch.notice : null;
  if (branchFallbackNotice) {
    continuityBlock = (continuityBlock ? continuityBlock + "\n" : "") + "- branchFallback: " + branchFallbackNotice;
  }
  const turnMeta = {
    rootThreadId: rootThreadId || chatTask.taskId,
    parentTaskId: existingThread?.parentTaskId || explicitParentTask?.taskId || continuity?.ancestorTaskId || null,
    lastWorkTaskId: continuity?.ancestorTaskId || null,
    boundBranch: liveBranch.fellBack ? null : (liveBranch.branch === "main" ? null : liveBranch.branch),
    boundPr: effectivePr,
    branchState: liveBranch.fellBack ? "merged_main" : (resolvedPrCtx?.merged ? "merged_main" : (continuity?.branchState || "none")),
    inheritBranch: liveBranch.fellBack ? null : (resolvedPrCtx?.merged ? null : (continuity?.inheritBranch || resolvedPrCtx?.branch || null)),
    inheritHeadSha: continuity?.inheritHeadSha || null,
    inheritDiff: (continuity?.inheritDiff?.length ? continuity.inheritDiff : (resolvedPrCtx?.files || [])),
    inheritPr: effectivePr,
    associatedPrNumbers: effectivePrNums,
  };
  const boundPayload = {
    rootThreadId: turnMeta.rootThreadId,
    parentTaskId: turnMeta.parentTaskId,
    lastWorkTaskId: turnMeta.lastWorkTaskId,
    boundBranch: turnMeta.boundBranch,
    boundPr: turnMeta.boundPr,
    branchState: turnMeta.branchState,
    associatedPrNumbers: turnMeta.associatedPrNumbers,
    ...(branchFallbackNotice ? { branchFallbackNotice, branchFallback: { from: candidateBoundBranch, to: "main", reason: liveBranch.reason } } : {}),
  };

  await audit(env, chatTask, "intent.routed", { layer: 1, intent: "single_agent_loop", confidence: 1, latencyMs: Date.now() - routeStartMs, running: false });

  const persistToolTurn = ({ reply, kind, thread, modelUsed = null, pendingAction = null, boundPr }) =>
    persistChatTurn({
      env, user, repo, chatTask, existingThread: thread || canonicalThread,
      instruction: message, userPrompt, reply, kind, attachments: parsedAtt.items,
      modelUsed, canPersistChat, turnId: body.turnId, keepChatTurn: true,
      turnMeta: { ...turnMeta, pendingAction, ...(boundPr !== undefined ? { boundPr } : {}) },
    });

  // Pending approval card on this thread: ordinary messages get a
  // deterministic waiting reply — no model, no tools, pending kept.
  if (isApprovalPending(canonicalThread?.pendingAction)) {
    // Intercept, do not append a new turn over the parked one and do
    // not let an explicit write batch bypass the pending card.
    const pending = canonicalThread.pendingAction;
    return json({
      kind: "chat", route: "awaiting_approval", routeLane: "task", hasToolCalls: false, approvalPending: true,
      reply: AWAITING_APPROVAL_REPLY, pendingAction: pending, approvalCard: pending.approvalCard || null,
      ...boundPayload, threadId: canonicalThread.taskId, threadStatus: "CHAT", repo, task: canonicalThread,
    }, 409);
  }

  // Task intent enqueues a durable chatTurn and returns 202; the DO
  // chat alarm advances it one model round per step (no loop in the
  // HTTP request). Ordinary chat falls through to synchronous
  // zero-tool streaming below (invariant 9).
  if (repo && isTaskIntentMessage({ message: userPrompt, explicitMessage: message, boundBranch: liveBranch.branch, boundPayload })) {
    const chatTurn = buildChatTurn({
      turnId: body.turnId || null, mode: "task", resultKindBase: "chat", user,
      message: userPrompt, explicitMessage: message, historyMsgs, continuityBlock,
      boundBranch: liveBranch.branch, boundPayload, turnMeta,
      preferredProvider, preferredModel, providerOrder, rotateKeysOn429,
      attachments: parsedAtt.items, env,
    });
    const isReset = canonicalThread?.status === "CANCELLED" && body.turnId && body.turnId !== canonicalThread.cancelledTurnId;
    const saved = await enqueueChatTurn({
      env, existing: canonicalThread, chatTurn,
      createBase: canonicalThread ? null : {
        taskId: chatTask.taskId, parentTaskId: turnMeta.parentTaskId ?? null, threadType: "chat",
        userId: user.userId, repo, ref: turnMeta.boundBranch || "main", correlationId: chatTask.correlationId,
        status: "CHAT", version: 1, attachments: [], steps: [], diff: [], branch: null, pr: null, error: null,
        createdAt: chatTurn.startedAt, updatedAt: chatTurn.startedAt,
      },
      recordPatch: isReset ? { status: "CHAT", turnReset: true } : {},
      deps: { provider, listSpecs: options.listSpecs, callTool: options.callTool, executeWorkspace: options.executeWorkspace, runnerDispatch: options.runnerDispatch },
    });
    return json({ kind: "queued_task", threadId: saved.taskId, turnId: saved.chatTurn?.turnId || body.turnId || null, task: saved, repo, ...boundPayload }, 202);
  }

  const plainMsgs = [
    { role: "system", content: "你是简洁的工程助手。直接自然回复用户；若需要操作仓库，请提示用户先选择目标仓库。" + (continuityBlock ? "\n\n" + continuityBlock : "") },
    ...historyMsgs,
    { role: "user", content: userPrompt },
  ];
  const plainStartedMs = Date.now();
  const deltaQueue = createDeltaQueue({
    emit: (events) => appendTaskEvents(env, { userId: user.userId, repo, taskId: chatTask.taskId, chatTurn: { turnId: body.turnId || null } }, events),
    turnId: body.turnId || null,
  });
  const reply = humanizeToolNamesInText(typeof provider.completeDetailed === "function"
    ? (await provider.completeDetailed(plainMsgs, { timeoutMs: 30000, jsonMode: false, onToken: deltaQueue.onToken(0) })).text
    : await provider.complete(plainMsgs));
  await deltaQueue.flush();
  const modelUsed = provider.lastUsed || { provider: provider.provider, model: provider.model };
  const saved = await persistChatTurn({
    env, user, repo, chatTask, existingThread: canonicalThread,
    instruction: message, userPrompt, reply, kind: "chat",
    attachments: parsedAtt.items, modelUsed, canPersistChat, turnId: body.turnId,
    turnMeta: { ...turnMeta, pendingAction: null },
    chatTurn: {
      ...buildChatTurn({ turnId: body.turnId || null, mode: "chat", user, message: userPrompt, explicitMessage: message, historyMsgs, continuityBlock, boundBranch: liveBranch.branch, boundPayload, turnMeta, preferredProvider, preferredModel, providerOrder, rotateKeysOn429, attachments: parsedAtt.items, state: "done", startedAt: new Date(plainStartedMs).toISOString() }),
      round: 1, reply, modelUsed, updatedAt: new Date().toISOString(),
      steps: [{ round: 0, state: "done", model: modelUsed, toolCalls: [], result: String(reply || "").slice(0, 2000), durationMs: Date.now() - plainStartedMs, at: new Date().toISOString() }],
    },
  });
  return json({ kind: "chat", routeLane: "chat", toolsMounted: false, hasToolCalls: false, toolCalls: [], reply, modelUsed, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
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

async function persistChatTurn({ env, user, repo, chatTask, existingThread, instruction, userPrompt, reply, kind, attachments, modelUsed, canPersistChat, turnId = "", turnMeta = {}, chatTurn = null, keepChatTurn = false }) {
  if (!canPersistChat) throw new Error("chat_persistence_unavailable");
  const now = new Date().toISOString();
  // Symmetric upsert: one user + one assistant per turnId, however many
  // times this turn is replayed or its approval is decided.
  let nextMessages = upsertTurnMessage(existingThread?.messages || [], { role: "user", content: userPrompt, at: now, ...(turnId ? { turnId } : {}), deliveryState: "synced" });
  nextMessages = upsertTurnMessage(nextMessages, { role: "assistant", content: reply, kind, ...(turnId ? { turnId } : {}), deliveryState: "synced", modelUsed, at: now });
  const nextTurns = nextMessages;
  const metaPatch = {
    rootThreadId: turnMeta.rootThreadId || existingThread?.rootThreadId || chatTask.taskId,
    ...(turnMeta.lastWorkTaskId ? { lastWorkTaskId: turnMeta.lastWorkTaskId } : {}),
    ...(turnMeta.boundBranch ? { boundBranch: turnMeta.boundBranch } : {}),
    ...(Object.hasOwn(turnMeta, "boundPr") && turnMeta.boundPr !== undefined ? { boundPr: turnMeta.boundPr } : {}),
    branchState: turnMeta.branchState || "none",
    ...(turnMeta.inheritBranch ? { inheritBranch: turnMeta.inheritBranch } : {}),
    ...(turnMeta.inheritHeadSha ? { inheritHeadSha: turnMeta.inheritHeadSha } : {}),
    ...(Array.isArray(turnMeta.inheritDiff) && turnMeta.inheritDiff.length ? { inheritDiff: turnMeta.inheritDiff } : {}),
    ...(turnMeta.inheritPr ? { inheritPr: turnMeta.inheritPr } : {}),
    ...(Array.isArray(turnMeta.associatedPrNumbers) && turnMeta.associatedPrNumbers.length ? { associatedPrNumbers: turnMeta.associatedPrNumbers } : {}),
    ...(Object.hasOwn(turnMeta, "pendingAction") ? { pendingAction: turnMeta.pendingAction } : {}),
    ...(chatTurn && !keepChatTurn ? { chatTurn } : {}),
  };
  if (existingThread) {
    const mergedAtt = [...(existingThread.attachments || []), ...attachments].slice(-8);
    return updateTaskRecord(env, existingThread, null, { messages: nextTurns, instruction: userPrompt.slice(0, 140), attachments: mergedAtt, modelUsed, ...(modelUsed?.rotation ? { rotationNoticeKey: `${modelUsed.rotation.from}->${modelUsed.rotation.to}` } : {}), lastTurnId: turnId || null, lastError: null, ...metaPatch, updatedAt: now });
  }
  return createTaskRecord(env, {
    taskId: chatTask.taskId, parentTaskId: turnMeta.parentTaskId ?? null, threadType: "chat", userId: user.userId, repo, ref: turnMeta.boundBranch || "main",
    correlationId: chatTask.correlationId, status: "CHAT", version: 1, instruction: instruction.slice(0, 140),
    messages: nextTurns, attachments, steps: [], diff: [], branch: null, pr: null, error: null, modelUsed, lastTurnId: turnId || null, ...metaPatch, createdAt: now, updatedAt: now,
  });
}

export async function startTask(instruction, repo, env, user, provider, options = {}) {
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。" }, access.status || 403);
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
  const rootThreadId = options.conversationThread ? (options.rootThreadId || continuity?.rootThreadId || options.conversationThread.rootThreadId || options.conversationThread.taskId) : (continuity?.rootThreadId || priorThread?.rootThreadId || priorThread?.taskId || parentTask?.rootThreadId || parentTask?.taskId || id);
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
    messages: upsertTurnMessage(priorMessages, { role: "user", content: userTurnContent, ...(options.turnId ? { turnId: options.turnId } : {}), at: new Date().toISOString() }),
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
    rootThreadId, conversationThreadId: options.conversationThread?.taskId || priorThread?.taskId || parentTask?.conversationThreadId || parentTask?.taskId || id, branchState,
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
    steps: [], diff: [], branch: null, pr: null, error: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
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
  const bindCheck = assertPolicyBinding({ context: task.executionContext, policyDecision: decision, scope: { principal: user.userId, repo, ref, task: id } });
  if (!bindCheck.ok) return json({ error: "policy_denied", message: "执行上下文与所选仓库或分支不匹配，已停止操作。" }, 403);
  if (!authorize(user, "audit:append", resource).allowed) return json({ error: "policy_denied" }, 403);
  try { await audit(env, task, "task.received", { repo, ref, contextVersion: "v1", attachmentCount: attachments.length }); }
  catch { return json({ error: "audit_unavailable", message: "审计写入失败，任务未创建。" }, 503); }
  if (!authorize(user, "provider:invoke", resource).allowed) return json({ error: "policy_denied" }, 403);
  await createTaskRecord(env, task);
  if (options.conversationThread && options.conversationThread.taskId !== id) await updateTaskRecord(env, options.conversationThread, null, { latestTaskId: id });
  let modelSteps;
  if (resolvedAction?.actionType === "delete_file" && Array.isArray(resolvedAction.targetPaths) && resolvedAction.targetPaths.length) {
    modelSteps = [{ id: "delete-target-files", title: "删除目标文件：" + resolvedAction.targetPaths.join("、"), status: "pending", source: "model" }];
  } else if (resolvedAction?.actionType === "patch_file" && Array.isArray(resolvedAction.targetPaths) && resolvedAction.targetPaths.length) {
    modelSteps = [{ id: "patch-target-files", title: "精确修改文件：" + resolvedAction.targetPaths.join("、"), status: "pending", source: "model" }];
  } else if (longDocSpec.enabled) {
    modelSteps = [];
  } else {
    const planMessages = [
      { role: "system", content: "Return JSON {steps:[{id,title}]} using lowercase hyphenated slug ids (e.g. add-smoke-note). Make a concrete ordered implementation plan for FILE MODIFICATIONS ONLY. Write every step title in natural Chinese. Every step must create, modify, or delete repository files. Never include branch creation, test-running, verification, CI, PR, approval, merge, or deployment steps — the server executes those deterministically." + (continuity ? "\n\n" + buildContinuityPromptBlock(continuity, instruction, resolvedPrCtx) : "") + (longDocSpec.enabled ? "\n\n" + LONGDOC_SYSTEM_RULES : "") },
      { role: "user", content: instruction + (skipReplayHistory ? "" : formatConversationContext(priorMessages)) + formatAttachmentSummary(attachments) },
    ];
    const runPlan = async (messages, switchProviderOrKey = false) => {
      try {
        return parseModelJson(await completeWithStepHeartbeat({ task, step: "生成初始任务计划", provider, messages, save: async (patch) => Object.assign(task, await updateTaskRecord(env, task, null, patch)), read: async () => await getTaskRecord(env, user.userId, repo, id) || task, timeoutMs: 60000 }, { switchProviderOrKey }));
      } catch (error) {
        const failure = humanizeToolError(error);
        await audit(env, task, "task.planning.failed", { error: failure.machineCode, humanMessage: failure.humanMessage }).catch(() => {});
        await updateTaskRecord(env, task, "FAILED", { error: failure.humanMessage }).catch(() => {});
        throw error;
      }
    };
    const plan = await runPlan(planMessages);
    try {
      modelSteps = sanitizePlan(plan);
    } catch (err) {
      if (!String(err?.message || "").startsWith("model_plan_has_no_usable_steps:")) throw err;
      const retryPlan = await runPlan([...planMessages, { role: "user", content: "Your previous plan only included server-owned workflow steps (branch, verification, PR, approval, or deploy). Return 1 to 3 concrete file-change steps only." }], true);
      try { modelSteps = sanitizePlan(retryPlan); }
      catch { modelSteps = [{ id: "apply-file-changes", title: "修改目标文件", status: "pending", source: "model" }]; }
    }
  }
  task.steps = serverSteps(modelSteps);
  const routeMs = options.routeStartMs ? Math.max(1, Date.now() - options.routeStartMs) : null;
  task.timings = { ...(routeMs !== null ? { routeMs } : {}) };
  Object.assign(task, await updateTaskRecord(env, task, null, { steps: task.steps, timings: task.timings, longDoc: task.longDoc }));
  try { await audit(env, task, "task.context_bound", { repo, ref, contextVersion: "v1", modelStepCount: task.steps.filter((s) => s.source === "model").length }); }
  catch { return json({ error: "audit_unavailable", message: "审计写入失败，任务未创建。" }, 503); }
  await Promise.all([
    registerCorrelationTask(env, task),
    ...(priorThread?.taskId ? [
      updateTaskRecord(env, priorThread, null, { upgradedToTaskId: id, pendingAction: null }).catch(() => {}),
      removeTaskIndexEntry(env, user.userId, repo, priorThread.taskId),
    ] : []),
  ]);
  if (!authorize(user, "task:advance", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有推进任务的权限，任务状态未改变。" }, 403);
  const modelUsed = resolvedAction ? null : (provider.lastUsed || { provider: provider.provider, model: provider.model });
  const bound = await updateTaskRecord(env, task, "CONTEXT_BOUND", { steps: task.steps, timings: task.timings, modelUsed, modelHistory: modelUsed ? [modelUsed] : [] });
  if (!authorize(user, "audit:append", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有安排后台任务的审计权限，任务未启动。" }, 403);
  try { await audit(env, bound, "task.execution.scheduled", {}); }
  catch { return json({ error: "audit_unavailable", message: "调度前审计写入失败，已停止调度。" }, 503); }
  if (!authorize(user, "workflow:schedule", resource).allowed) return json({ error: "policy_denied", message: "当前账号没有安排后台执行的权限，任务未启动。" }, 403);
  await scheduleTask(env, bound);
  return json({ kind: "work", taskId: id, threadId: options.conversationThread?.taskId || id, rootThreadId, parentTaskId, lastWorkTaskId: continuity?.ancestorTaskId || null, correlationId, ref, branchState, boundBranch: task.boundBranch || null, boundPr: effectivePr, preferredPrNumber, status: "CONTEXT_BOUND", steps: task.steps, timings: task.timings, modelUsed, ...(options.pendingActionCleared ? { pendingActionCleared: true } : {}), ...(resolvedAction ? { resolvedAction } : {}), ...(priorThread?.taskId ? { upgradedFromThreadId: priorThread.taskId } : {}) }, 202);
}