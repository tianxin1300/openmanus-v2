import { PROVIDERS, getProvider } from "../providers/index.mjs";
import { parseModelJson, redactAllSecrets } from "../providers/keys.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { bindExecutionContext, createExecutionEnvelope, deriveCorrelationId, isValidRef } from "../contracts/v1/execution-context.mjs";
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
  buildPendingAction,
  looksLikeDeleteIntent,
} from "./pending-action.mjs";
import { tryFastLaneChat, tryFastLaneWork } from "./fast-lane.mjs";
import { withStepHeartbeat } from "./step-heartbeat.mjs";
import { handleRunningTaskMessage } from "./running-message.mjs";
import { routeIntent, classifyDeterministicIntent } from "./intent-router.mjs";
import { buildCommandConfirmationQuestion, extractRollbackVersionId, isCommandExplainIntent, isDeploymentCommand } from "./command-confirmation.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { deployRuntimeManual, rollbackRuntimeManual } from "./deploy.mjs";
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
      "github:pr:create", "github:pr:merge", "workspace:exec",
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
  return handleRunningTaskMessage(body, env, user, attachments);
}

async function runConfirmedChatCommand({ env, user, repo, task, command, branch, provider }) {
  if (isDeploymentCommand(command)) {
    if (/\bwrangler\s+deploy\b/i.test(command)) {
      const response = await deployRuntimeManual(new Request("https://app.internal/api/runtime/deploy", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo }),
      }), env, user);
      const data = await response.json().catch(() => ({}));
      const runLink = data.runUrl ? "\n\nActions Run: " + data.runUrl : "";
      return { kind: "chat", status: response.status, reply: String(data.message || data.error || "部署请求已交由生产部署通道处理。") + runLink, data };
    }
    const targetVersionId = extractRollbackVersionId(command);
    if (!targetVersionId) {
      const question = String(await provider.complete([
        { role: "system", content: "用户要求回滚生产 Worker，但命令没有目标 Version ID。请只询问目标 Version ID，并说明回滚会走生产部署通道；不要执行回滚。" },
        { role: "user", content: JSON.stringify({ command, repo }) },
      ], { timeoutMs: 30000 })).trim();
      if (!question) throw new Error("rollback_version_clarification_empty");
      return { kind: "clarify", status: 200, reply: question };
    }
    const response = await rollbackRuntimeManual(new Request("https://app.internal/api/runtime/rollback", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo, targetVersionId }),
    }), env, user);
    const data = await response.json().catch(() => ({}));
    const runLink = data.runUrl ? "\n\nActions Run: " + data.runUrl : "";
    return { kind: "chat", status: response.status, reply: String(data.message || data.error || "回滚请求已交由生产部署通道处理。") + runLink, data };
  }
  if (!branch || branch === "main") {
    const question = String(await provider.complete([
      { role: "system", content: "当前聊天没有绑定可执行的任务分支。请简短询问用户是否先启动一个工作任务以创建临时分支，再运行已确认命令。不要在 main 上执行命令。" },
      { role: "user", content: JSON.stringify({ command, repo, branch: branch || null }) },
    ], { timeoutMs: 30000 })).trim();
    if (!question) throw new Error("workspace_branch_clarification_empty");
    return { kind: "clarify", status: 200, reply: question };
  }
  const principal = actor(user);
  const resourceScope = { tenantId: user.userId, projectId: repo, resourceId: task.taskId, repo, ref: branch, taskId: task.taskId };
  const executionContext = createExecutionEnvelope({
    principal, repo, ref: branch, taskId: task.taskId, operation: "workspace.exec",
    authorization: { capabilitySet: principal.capabilitySet, resourceScope },
    control: { deadline: new Date(Date.now() + 300000).toISOString(), budget: {}, idempotencyKey: "cmd-" + crypto.randomUUID() },
    evidence: { traceId: crypto.randomUUID(), eventId: crypto.randomUUID(), evidenceRefs: [] },
  });
  const commandTask = { ...task, repo, branch, ref: branch, executionContext };
  const execution = await executeWorkspaceTool({
    env, principal, task: commandTask, toolName: "workspace_exec",
    args: { commands: [command] }, agentProvider: "user", toolCallId: "cmd-" + crypto.randomUUID(),
  });
  const output = (execution.logs || []).map((line) => redactAllSecrets(String(line), env)).join("\n").trim();
  const runLink = execution.run_url ? "\n\nActions Run: " + execution.run_url : "";
  const reply = execution.ok
    ? "命令已在分支「" + branch + "」执行（" + execution.status + "）。输出：" + (output ? "\n\n" + output : "（Runner 未返回文本输出。）")
    : "命令未执行成功（" + String(execution.error || execution.status || "unknown") + "）。输出：" + (output || "（无输出）");
  return { kind: "chat", status: execution.ok ? 200 : 502, reply: reply + runLink, execution };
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
  const userSettings = await readUserSettings(env, user.userId);
  let repoAccess = null;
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
  const canPersistChat = Boolean(env?.TASKS && repo);
  let existingThread = null, requestedWorkTask = null;
  if (requestedThreadId) {
    if (!canPersistChat) return json({ error: "repository_not_allowlisted" }, 403);
    const tRes = { tenantId: user.userId, projectId: repo, resourceId: requestedThreadId };
    if (!authorize(user, "chat:send", tRes).allowed || !authorize(user, "task:read", tRes).allowed) return json({ error: "policy_denied", message: "当前账号没有在此仓库执行这项操作的权限，任务未被修改。" }, 403);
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
  if (!decision.allowed) return json({ error: "policy_denied", message: "当前账号没有创建或推进这项任务的权限。" }, 403);
  const auditDecision = authorize(user, "audit:append", resource);
  if (!auditDecision.allowed) return json({ error: "policy_denied", message: "当前账号没有写入必要审计记录的权限，任务未启动。" }, 403);
  await audit(env, chatTask, "chat.message.received", { messageLength: message.length, attachmentCount: parsedAtt.items.length });
  const providerDecision = authorize(user, "provider:invoke", resource);
  if (!providerDecision.allowed) return json({ error: "policy_denied", message: "当前账号没有使用所选模型供应商的权限，请检查账户连接和授权。" }, 403);

  const prRefs = extractPrReferences(message, repo, continuity?.associatedPrNumbers || []);
  const prSearchNumbers = prRefs.prNumbers.length
    ? prRefs.prNumbers
    : (continuity?.boundPr?.number && !(continuity?.inheritDiff?.length) ? [continuity.boundPr.number] : []);
  const resolvedPrCtx = repo && prSearchNumbers.length
    ? (repoAccess = await githubAppAccess(env, user, repo), repoAccess?.ok ? await resolvePrTargetContext({ env, repo, prNumbers: prSearchNumbers, scope: { user }, continuity }) : null)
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
    await audit(env, chatTask, "intent.routed", { layer: 1, intent: "pending_action_" + detTurn.decision, confidence: 1, latencyMs: Date.now() - routeStartMs, running: false });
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
      if (detTurn.resolvedAction?.actionType === "workspace_exec" || detTurn.resolvedAction?.actionType === "deployment_command") {
        const command = String(detTurn.resolvedAction.command || "").trim();
        const commandBranch = detTurn.resolvedAction.branch || continuity?.boundBranch || resolvedPrCtx?.branch || null;
        const commandResult = await runConfirmedChatCommand({
          env, user, repo, task: existingThread || chatTask, command, branch: commandBranch, provider,
        });
        const refreshedThread = existingThread
          ? await getTaskRecord(env, user.userId, repo, existingThread.taskId).catch(() => existingThread)
          : existingThread;
        const saved = await persistChatTurn({
          env, user, repo, chatTask, existingThread: refreshedThread, instruction: message, userPrompt,
          reply: commandResult.reply, kind: commandResult.kind, attachments: parsedAtt.items,
          modelUsed: null, canPersistChat, turnMeta: { ...turnMeta, pendingAction: null },
        });
        return json({
          kind: commandResult.kind, reply: commandResult.reply, pendingAction: null, pendingActionCleared: true,
          ...(commandResult.execution ? { commandExecution: {
            status: commandResult.execution.status, runId: commandResult.execution.run_id,
            runUrl: commandResult.execution.run_url, changedPaths: commandResult.execution.changed_paths || [],
          } } : {}),
          ...boundPayload,
          ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}),
        }, commandResult.status || 200);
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

  const deterministicRoute = classifyDeterministicIntent(message, { running: false });
  if (deterministicRoute?.intent === "command_execution" || deterministicRoute?.intent === "clarify_slot") {
    await audit(env, chatTask, "intent.routed", { layer: 1, intent: deterministicRoute.intent, confidence: deterministicRoute.confidence, latencyMs: Date.now() - routeStartMs, running: false });
    const command = deterministicRoute.intent === "command_execution";
    const commandText = command ? redactAllSecrets(message, env) : message;
    const branch = resolvedPrCtx?.branch || continuity?.boundBranch || null;
    const question = command ? buildCommandConfirmationQuestion(commandText, repo, branch) : "我看到了 PR 编号或链接。你希望我查看、解释、审查，还是对它做具体修改？";
    const pendingAction = command
      ? buildPendingAction({ actionType: "command_confirmation", knownParams: { repo, branch, command: commandText }, missingSlots: ["action"], question })
      : buildClarifyForResult({ message, question, repo, continuity, resolvedPrCtx });
    const saved = await persistChatTurn({ env, user, repo, chatTask, existingThread, instruction: commandText, userPrompt: command ? redactAllSecrets(userPrompt, env) : userPrompt, reply: question, kind: "clarify", attachments: parsedAtt.items, modelUsed: null, canPersistChat, turnMeta: { ...turnMeta, pendingAction } });
    return json({ kind: "clarify", reply: question, question, pendingAction, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
  }

  const fastChat = await tryFastLaneChat({ env, user, repo, message, continuity, resolvedPrCtx, routeStartMs, contextMs });
  if (fastChat?.matched) {
    await audit(env, chatTask, "intent.routed", { layer: 1, intent: "chat", confidence: 1, latencyMs: fastChat.timings?.routeMs ?? Date.now() - routeStartMs, running: false });
    const saved = await persistChatTurn({ env, user, repo, chatTask, existingThread, instruction: message, userPrompt, reply: fastChat.reply, kind: "chat", attachments: parsedAtt.items, modelUsed: null, canPersistChat, turnMeta: { ...turnMeta, pendingAction: null } });
    return json({ kind: "chat", reply: fastChat.reply, fastLane: fastChat.fastLane, timings: fastChat.timings, modelUsed: null, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
  }
  const fastWork = repo ? tryFastLaneWork({ message, continuity, resolvedPrCtx }) : null;
  if (fastWork?.kind === "work") {
    await audit(env, chatTask, "intent.routed", { layer: 1, intent: "work", confidence: 1, latencyMs: Date.now() - routeStartMs, running: false });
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

  const explainPendingCommand = existingThread?.pendingAction?.actionType === "command_confirmation" && isCommandExplainIntent(message);
  const routed = longDocIntent ? { intent: "work", layer: 1, confidence: 1, latencyMs: Date.now() - routeStartMs } : explainPendingCommand ? { intent: "chat", layer: 1, confidence: 1, latencyMs: 0 } : await routeIntent({ message, provider, running: false, context: continuityBlock || "", env });
  await audit(env, chatTask, "intent.routed", { layer: routed.layer, intent: routed.intent, confidence: routed.confidence, latencyMs: routed.latencyMs, running: false });
  let modelUsed = provider.lastUsed || { provider: provider.provider, model: provider.model };
  if (routed.intent === "clarify_slot" || routed.intent === "command_execution") {
    const command = routed.intent === "command_execution";
    const commandText = command ? redactAllSecrets(message, env) : message;
    const branch = resolvedPrCtx?.branch || continuity?.boundBranch || null;
    let question = command ? buildCommandConfirmationQuestion(commandText, repo, branch) : "";
    if (!command) {
      question = String(await provider.complete([
        { role: "system", content: "你正在帮助用户澄清一条尚未启动任务的消息。结合仓库、分支、已有会话上下文和用户原话，只问一个最关键的澄清问题。不要执行任务，不要给固定选项菜单，不要假设用户要修改代码；用自然中文简短回答。" },
        { role: "user", content: JSON.stringify({ message, repo, branch, continuity: continuityBlock || "", resolvedPullRequest: resolvedPrCtx || null, missingSlots: routed.missingSlots || [], routedIntent: routed.intent }) },
      ], { timeoutMs: 30000 })).trim();
      if (!question) throw new Error("intent_clarification_empty");
    }
    const pendingAction = command
      ? buildPendingAction({ actionType: "command_confirmation", knownParams: { repo, branch, command: commandText }, missingSlots: ["action"], question })
      : buildClarifyForResult({ message, question, repo, continuity, resolvedPrCtx });
    const saved = await persistChatTurn({ env, user, repo, chatTask, existingThread, instruction: commandText, userPrompt: command ? redactAllSecrets(userPrompt, env) : userPrompt, reply: question, kind: "clarify", attachments: parsedAtt.items, modelUsed, canPersistChat, turnMeta: { ...turnMeta, pendingAction } });
    return json({ kind: "clarify", reply: question, question, pendingAction, modelUsed, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) });
  }
  if (routed.intent !== "work") {
    let reply = "";
    if (!reply) {
      reply = await provider.complete([{ role: "system", content: (explainPendingCommand ? "Explain the previously pasted command, its arguments, likely effects and risks in Chinese. Do not execute it or create a script." : longDocIntent ? LONGDOC_CHAT_GUARD_PROMPT : "You are a concise engineering assistant. Keep short answers directly in chat with clear Markdown, fenced code blocks, and inline code where helpful.") + (continuityBlock ? "\n\n" + continuityBlock : "") }, ...historyMsgs, { role: "user", content: userPrompt }]);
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
  if (!bindCheck.ok) return json({ error: "policy_denied", message: "执行上下文与所选仓库或分支不匹配，已停止操作。" }, 403);
  const auditDecision = authorize(user, "audit:append", resource);
  if (!auditDecision.allowed) return json({ error: "policy_denied", reason: auditDecision.reason }, 403);
  try {
    await audit(env, task, "task.received", { repo, ref, contextVersion: "v1", attachmentCount: attachments.length });
  } catch {
    return json({ error: "audit_unavailable", message: "审计写入失败，任务未创建。" }, 503);
  }
  const providerDecision = authorize(user, "provider:invoke", resource);
  if (!providerDecision.allowed) return json({ error: "policy_denied", reason: providerDecision.reason }, 403);
  await createTaskRecord(env, task);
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
    const runPlan = async (messages, switchProviderOrKey = false) => { try { return parseModelJson(await withStepHeartbeat({ task, step: "生成初始任务计划", save: async (patch) => Object.assign(task, await updateTaskRecord(env, task, null, patch)), read: async () => await getTaskRecord(env, user.userId, repo, id) || task, timeoutMs: 60000 }, (signal) => provider.complete(messages, { timeoutMs: 60000, signal, switchProviderOrKey }))); } catch (error) { await updateTaskRecord(env, task, "FAILED", { error: String(error?.message || error).slice(0, 500) }).catch(() => {}); throw error; } };
    const plan = await runPlan(planMessages);
    try {
      modelSteps = sanitizePlan(plan);
    } catch (err) {
      if (!String(err?.message || "").startsWith("model_plan_has_no_usable_steps:")) throw err;
      const retryPlan = await runPlan([...planMessages, { role: "user", content: "Your previous plan only included server-owned workflow steps (branch, verification, PR, approval, or deploy). Return 1 to 3 concrete file-change steps only." }], true);
      try {
        modelSteps = sanitizePlan(retryPlan);
      } catch {
        modelSteps = [{ id: "apply-file-changes", title: "修改目标文件", status: "pending", source: "model" }];
      }
    }
  }
  task.steps = serverSteps(modelSteps);
  const routeMs = options.routeStartMs ? Math.max(1, Date.now() - options.routeStartMs) : null;
  task.timings = { ...(options.fastLane ? { fastLane: options.fastLane } : {}), ...(routeMs !== null ? { routeMs } : {}) };
  Object.assign(task, await updateTaskRecord(env, task, null, { steps: task.steps, timings: task.timings, longDoc: task.longDoc }));
  try {
    await audit(env, task, "task.context_bound", { repo, ref, contextVersion: "v1", modelStepCount: task.steps.filter((s) => s.source === "model").length });
  } catch {
    return json({ error: "audit_unavailable", message: "审计写入失败，任务未创建。" }, 503);
  }
  await Promise.all([
    registerCorrelationTask(env, task),
    ...(priorThread?.taskId ? [
      updateTaskRecord(env, priorThread, null, { upgradedToTaskId: id, pendingAction: null }).catch(() => {}),
      removeTaskIndexEntry(env, user.userId, repo, priorThread.taskId),
    ] : []),
  ]);
  const advanceDecision = authorize(user, "task:advance", resource);
  if (!advanceDecision.allowed) return json({ error: "policy_denied", message: "当前账号没有推进任务的权限，任务状态未改变。" }, 403);
  const modelUsed = resolvedAction ? null : (provider.lastUsed || { provider: provider.provider, model: provider.model });
  const bound = await updateTaskRecord(env, task, "CONTEXT_BOUND", {
    steps: task.steps,
    timings: task.timings,
    modelUsed,
    modelHistory: modelUsed ? [modelUsed] : [],
  });
  const auditScheduleDecision = authorize(user, "audit:append", resource);
  if (!auditScheduleDecision.allowed) return json({ error: "policy_denied", message: "当前账号没有安排后台任务的审计权限，任务未启动。" }, 403);
  try {
    await audit(env, bound, "task.execution.scheduled", {});
  } catch {
    return json({ error: "audit_unavailable", message: "调度前审计写入失败，已停止调度。" }, 503);
  }
  const scheduleDecision = authorize(user, "workflow:schedule", resource);
  if (!scheduleDecision.allowed) return json({ error: "policy_denied", message: "当前账号没有安排后台执行的权限，任务未启动。" }, 403);
  await scheduleTask(env, bound);
  return json({ kind: "work", taskId: id, threadId: rootThreadId, rootThreadId, parentTaskId, lastWorkTaskId: continuity?.ancestorTaskId || null, correlationId, ref, branchState, boundBranch: task.boundBranch || null, boundPr: effectivePr, preferredPrNumber, status: "CONTEXT_BOUND", steps: task.steps, timings: task.timings, modelUsed, ...(options.pendingActionCleared ? { pendingActionCleared: true } : {}), ...(resolvedAction ? { resolvedAction } : {}), ...(priorThread?.taskId ? { upgradedFromThreadId: priorThread.taskId } : {}) }, 202);
}
