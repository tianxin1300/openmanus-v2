import { getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { evaluatePolicy } from "../policy/index.mjs";
import { getProvider } from "../providers/index.mjs";
import { routeIntent } from "./intent-router.mjs";
import { buildPendingAction, looksLikeCancelIntent } from "./pending-action.mjs";
import { buildCommandConfirmationQuestion, commandNeedsImpactConfirmation, extractRollbackVersionId, isCommandExplainIntent, isCommandExecuteIntent, isDeploymentCommand, isExplicitHighImpactConfirmation } from "./command-confirmation.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { deployRuntimeManual, rollbackRuntimeManual } from "./deploy.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { humanizeToolError } from "./humanize-error.mjs";
import { json } from "../shared/http.mjs";

const STOP_STATES = new Set(["AWAITING_APPROVAL", "DELIVERED", "FAILED", "CANCELLED", "TIMED_OUT", "PARTIALLY_DELIVERED", "BLOCKED"]);

function allowed(user, capability, resource) {
  const principal = {
    tenantId: user.userId, userId: user.userId, actorId: user.actorId,
    actorType: user.actorType, authnMethod: user.authnMethod,
    capabilitySet: [capability], resourceScope: resource,
  };
  return evaluatePolicy({ principal, capability, resource }).allowed;
}

function progressFor(task) {
  const steps = Array.isArray(task.steps) ? task.steps : [];
  const done = steps.filter((step) => step.status === "completed").length;
  const active = steps.find((step) => step.status === "in_progress") || steps.find((step) => step.status === "failed");
  const start = Date.parse(task.createdAt || "");
  const elapsedSeconds = Number.isFinite(start) ? Math.max(0, Math.floor((Date.now() - start) / 1000)) : null;
  const longDoc = task.longDocState;
  const writtenChars = (longDoc?.chaptersEvidence || []).reduce((sum, item) => sum + (Number(item.actualChars) || 0), 0);
  const currentStepNumber = steps.length ? Math.min(done + (active ? 1 : 0), steps.length) : 0;
  const waitingFor = task.status === "CANCELLED" ? "任务已停止"
    : task.status === "AWAITING_APPROVAL" ? "等待你审批代码变更"
      : task.deployStatus === "pending" ? "生产部署流水线返回结果"
        : task.status === "VERIFYING" ? "自动化验证结果"
          : task.status === "EXECUTING" && task.longDoc?.enabled ? "模型返回本章正文或章节结构"
            : task.status === "EXECUTING" ? "模型返回当前步骤结果"
              : task.status === "DELIVERED" ? "没有待办，任务已交付"
                : active ? "当前步骤完成后继续" : "下一步调度";
  return {
    completedSteps: done,
    totalVisibleSteps: steps.length,
    currentStepNumber,
    currentStep: active?.title || (task.status === "VERIFYING" ? "检查文件和测试" : "准备下一步"),
    waitingFor,
    elapsedSeconds,
    ...(longDoc ? {
      chapter: Math.min((longDoc.currentChapterIndex || 0) + 1, longDoc.totalChapters || (longDoc.currentChapterIndex || 1)),
      totalChapters: longDoc.totalChapters || null,
      writtenChars,
      file: longDoc.path || null,
    } : {}),
  };
}

function formatProgress(progress) {
  const elapsed = progress.elapsedSeconds === null ? "耗时暂不可用" : "已耗时 " + progress.elapsedSeconds + " 秒";
  const longDoc = progress.totalChapters
    ? "；长文第 " + progress.chapter + "/" + progress.totalChapters + " 章，已写约 " + progress.writtenChars + " 字"
    : "";
  const step = progress.totalVisibleSteps ? "第 " + progress.currentStepNumber + "/" + progress.totalVisibleSteps + " 步" : "步骤尚未生成";
  return "当前任务进度：" + step + "，已完成 " + progress.completedSteps + " 项，当前步骤「" + progress.currentStep + "」；目前在等：" + progress.waitingFor + "；" + elapsed + longDoc + "。";
}

function filesOnBranch(task) {
  const paths = new Set((Array.isArray(task.diff) ? task.diff : []).map((item) => item?.path).filter(Boolean));
  if (task.longDocState?.path && task.longDocState?.writtenToBranch) paths.add(task.longDocState.path);
  return [...paths];
}

function buildCancelReply(task, progress) {
  const completed = (task.steps || []).filter((step) => step.status === "completed");
  const active = (task.steps || []).find((step) => step.status === "in_progress");
  const files = filesOnBranch(task);
  const chapterCount = task.longDocState?.completedChapters?.length || 0;
  const where = active?.title ? "停止时正在「" + active.title + "」" : "停止时没有正在运行的步骤";
  const fileText = files.length
    ? "已写入 " + files.join("、") + "；这些改动保留在分支「" + (task.branch || "尚未创建") + "」上，没有自动删除。"
    : "尚未落盘文件改动，没有需要保留或丢弃的文件。";
  const chapterText = task.longDocState ? "已完成 " + chapterCount + " 章，累计约 " + progress.writtenChars + " 字。" : "";
  const nextStep = task.longDocState ? "下一步可从第 " + (chapterCount + 1) + " 章继续，或先检查已保留的论文文件。" : "下一步可先查看分支改动，再决定是否重新发起任务。";
  return "任务已停止。已完成 " + completed.length + " 项；" + where + "。" + chapterText + fileText + nextStep + "当前任务状态为“已取消”。";
}

export async function handleRunningTaskMessage(body, env, user, attachments = []) {
  const repo = typeof body.repo === "string" ? body.repo.trim() : "";
  const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!repo || !taskId || !message) return json({ error: "task_message_invalid", message: "缺少仓库、任务编号或消息内容。" }, 400);
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "无法确认当前账号仍有权访问这个仓库，请检查 GitHub App 授权范围后重试。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: taskId };
  if (!allowed(user, "chat:send", resource) || !allowed(user, "task:read", resource)) return json({ error: "policy_denied", message: "当前账号没有查看或继续这项任务的权限，任务未被修改。" }, 403);
  const task = await getTaskRecord(env, user.userId, repo, taskId);
  if (!task || task.userId !== user.userId || task.repo !== repo) return json({ error: "task_not_found", message: "找不到这项任务，或任务不属于当前账号；没有执行任何改动。" }, 404);
  if (STOP_STATES.has(task.status)) return json({ error: "task_not_active", message: "这项任务已经停止或进入审批阶段，请在新消息中说明下一步要做什么。" }, 409);
  if (!allowed(user, "audit:append", resource)) return json({ error: "policy_denied", message: "当前账号没有记录任务操作的权限，任务未被修改。" }, 403);

  const progress = progressFor(task);
  const routeStartMs = Date.now();
  const provider = getProvider(env, {
    preferredProvider: task.preferredProvider || undefined,
    preferredModel: task.preferredModel || undefined,
    providerOrder: Array.isArray(task.providerOrder) ? task.providerOrder : undefined,
    rotateKeysOn429: typeof task.rotateKeysOn429 === "boolean" ? task.rotateKeysOn429 : true,
  });
  if (task.pendingAction?.actionType === "command_confirmation" && !looksLikeCancelIntent(message) && (isCommandExplainIntent(message) || isCommandExecuteIntent(message))) {
    if (!allowed(user, "task:advance", resource)) return json({ error: "policy_denied", message: "当前账号没有修改任务要求的权限，任务未被修改。" }, 403);
    const command = task.pendingAction.knownParams?.command || "";
    const explain = isCommandExplainIntent(message);
    await auditFor(env, task).write(buildEventEnvelope(task, "intent.routed", {
      layer: 1, intent: explain ? "command_explanation" : "command_execution_confirmation", confidence: 1, latencyMs: Math.max(1, Date.now() - routeStartMs), running: true,
    }));
    if (explain) {
      let explanation = "";
      try {
        explanation = await provider.complete([
          { role: "system", content: "Explain the command's purpose, important arguments, likely effects and risks. Do not execute it or suggest saving it as a script. Answer in Chinese and distinguish verified behavior from assumptions.\nCommand: " + command },
          { role: "user", content: "请解释这条命令。" },
        ], { timeoutMs: 30000 });
      } catch (error) {
        explanation = humanizeToolError(error, { repo }).humanMessage;
      }
      const next = await updateTaskRecord(env, task, null, { pendingAction: null });
      return json({ kind: "running_chat", taskId, status: next.status, task: next, progress, reply: String(explanation || "").trim() + "\n\n" + formatProgress(progress) });
    }
    if (commandNeedsImpactConfirmation(command) && (!task.pendingAction.impactConfirmed || !isExplicitHighImpactConfirmation(message))) {
      const pendingAction = { ...task.pendingAction, impactConfirmed: true };
      const next = await updateTaskRecord(env, task, null, { pendingAction });
      return json({
        kind: "running_clarify", taskId, status: next.status, task: next, progress, pendingAction,
        reply: "该命令涉及删除、覆盖、权限变更或生产影响。目标仓库「" + repo + "」、分支「" + (task.branch || "未创建") + "」。请再次明确回复「确认影响并执行」；未收到二次确认前不会执行。" + "\n\n" + formatProgress(progress),
      });
    }
    if (isDeploymentCommand(command)) {
      if (/\bwrangler\s+deploy\b/i.test(command)) {
        const deployResponse = await deployRuntimeManual(new Request("https://app.internal/api/runtime/deploy", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ repo }),
        }), env, user);
        const deployResult = await deployResponse.json().catch(() => ({}));
        const next = await updateTaskRecord(env, task, null, { pendingAction: null });
        return json({ kind: "running_chat", taskId, status: next.status, task: next, progress, reply: String(deployResult.message || deployResult.error || "部署请求已交由生产部署通道处理。") + "\n\n" + formatProgress(progress) });
      }
      const targetVersionId = extractRollbackVersionId(command);
      if (!targetVersionId) {
        const next = await updateTaskRecord(env, task, null, { pendingAction: null });
        return json({ kind: "running_clarify", taskId, status: next.status, task: next, progress, reply: "回滚命令不会在 Workspace Runner 或 Shell 中执行。请重新提交包含完整 Cloudflare Worker Version ID 的回滚命令；该目标会先核验生产部署历史，再要求二次确认并交给部署流水线。" + "\n\n" + formatProgress(progress) });
      }
      const rollbackResponse = await rollbackRuntimeManual(new Request("https://app.internal/api/runtime/rollback", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repo, targetVersionId, taskId }),
      }), env, user);
      const rollbackResult = await rollbackResponse.json().catch(() => ({}));
      const next = await updateTaskRecord(env, task, null, { pendingAction: null });
      return json({ kind: "running_chat", taskId, status: next.status, task: next, progress, reply: String(rollbackResult.message || rollbackResult.error || "回滚请求已交由生产部署流水线处理。") + "\n\n" + formatProgress(progress) }, rollbackResponse.status);
    }
    if (!allowed(user, "workspace:exec", resource)) return json({ error: "policy_denied", message: "当前账号没有工作区命令执行权限；命令未运行。" }, 403);
    const execution = await executeWorkspaceTool({
      env, principal: user, task, toolName: "workspace_exec",
      args: { commands: [command] }, agentProvider: "user", toolCallId: "cmd-" + crypto.randomUUID(),
    });
    const next = await updateTaskRecord(env, task, null, { pendingAction: null, workspaceSnapshots: task.workspaceSnapshots || [] });
    const commandOutput = (execution.logs || []).map((line) => redactAllSecrets(String(line), env)).join("\n").trim();
    const runLink = execution.run_url ? "\n\nActions Run: " + execution.run_url : "";
    const reply = execution.ok
      ? "命令已在任务分支工作区执行（" + execution.status + "）。退出日志如下：" + (commandOutput ? "\n\n" + commandOutput : "（Runner 未返回文本输出。）")
      : "命令未执行成功，工作区策略或 Runner 返回：" + String(execution.error || execution.status || "unknown") + (commandOutput ? "\n\n" + commandOutput : "");
    return json({ kind: "running_chat", taskId, status: next.status, task: next, progress, reply: reply + runLink + "\n\n" + formatProgress(progress) });
  }

  const routed = await routeIntent({
    message, provider, running: true,
    context: "任务：" + task.instruction + "\n状态：" + task.status + "\n进度：" + formatProgress(progress), env,
  });
  await auditFor(env, task).write(buildEventEnvelope(task, "intent.routed", {
    layer: routed.layer, intent: routed.intent, confidence: routed.confidence,
    latencyMs: routed.latencyMs, running: true,
  }));

  if (routed.intent === "cancel") {
    if (!allowed(user, "task:cancel", resource) || !allowed(user, "task:advance", resource)) return json({ error: "policy_denied" }, 403);
    await auditFor(env, task).write(buildEventEnvelope(task, "task.cancel.requested", {
      completedSteps: progress.completedSteps, files: filesOnBranch(task),
    }));
    const next = await updateTaskRecord(env, task, "CANCELLED", { cancelRequestedAt: new Date().toISOString(), pendingAction: null });
    return json({ kind: "running_cancelled", taskId, status: next.status, reply: buildCancelReply(task, progress), task: next, progress });
  }



  if (routed.intent === "running_question" || routed.intent === "chat") {
    const history = (Array.isArray(task.messages) ? task.messages.slice(-8) : [])
      .filter((item) => item?.role && item?.content)
      .map((item) => ({ role: item.role === "assistant" ? "assistant" : "user", content: String(item.content).slice(0, 2500) }));
    const reply = await provider.complete([
      { role: "system", content: "你是当前任务的协作助手。只回答用户这轮问题或闲聊，不得把问题解释成纠偏指令，不得改变任务、不提出新步骤、不声称已修改文件。回答必须结合真实任务进度，最后用一句话说明当前正在做什么、在等什么和已耗时。\n" + formatProgress(progress) + "\n任务目标：" + task.instruction + "\n已完成文件：" + (filesOnBranch(task).join("、") || "尚无") },
      ...history,
      { role: "user", content: message },
    ], { timeoutMs: 30000 });
    const answer = String(reply || "").trim();
    const progressText = formatProgress(progress);
    const finalReply = answer.includes(progressText) ? answer : answer + "\n\n" + progressText;
    return json({ kind: "running_chat", taskId, status: task.status, reply: finalReply, progress, task });
  }

  if (routed.intent === "command_execution") {
    if (!allowed(user, "task:advance", resource)) return json({ error: "policy_denied" }, 403);
    const command = redactAllSecrets(message, env);
    const question = buildCommandConfirmationQuestion(command, repo, task.branch);
    const pendingAction = buildPendingAction({ actionType: "command_confirmation", knownParams: { repo, branch: task.branch, command }, missingSlots: ["action"], question });
    const next = await updateTaskRecord(env, task, null, { pendingAction });
    await auditFor(env, next).write(buildEventEnvelope(next, "task.command.confirmation_requested", { commandLength: command.length, intent: "command_execution" }));
    return json({ kind: "running_clarify", taskId, status: next.status, task: next, pendingAction, reply: question + "\n\n" + formatProgress(progress), progress });
  }
  if (routed.intent === "clarify_slot" || routed.needsClarification || routed.intent === "work" || routed.intent !== "correction") {
    const clarification = String(await provider.complete([
      { role: "system", content: "你正在一个运行中的任务里处理用户的新消息。结合原任务、当前进度和缺失槽位，判断用户最可能的意思，只问一个最关键的澄清问题。不要执行任务，不要把消息写入纠偏记录，不要给固定选项菜单；用自然中文简短回答。" },
      { role: "user", content: JSON.stringify({ message, task: task.instruction, currentStep: progress.currentStep, waitingFor: progress.waitingFor, missingSlots: routed.missingSlots || [], routedIntent: routed.intent }) },
    ], { timeoutMs: 30000 })).trim();
    if (!clarification) throw new Error("running_message_clarification_empty");
    return json({ kind: "running_clarify", taskId, status: task.status, reply: clarification + "\n\n" + formatProgress(progress), progress, missingSlots: routed.missingSlots || [] });
  }
  if (!allowed(user, "task:advance", resource)) return json({ error: "policy_denied" }, 403);
  await auditFor(env, task).write(buildEventEnvelope(task, "task.message.received", {
    messageLength: message.length, attachmentCount: attachments.length, intent: "correction",
  }));
  const mergedAttachments = [...(task.attachments || []), ...attachments].slice(-8);
  const next = await updateTaskRecord(env, task, null, {
    messages: [...(task.messages || []), { role: "user", content: message, at: new Date().toISOString(), metaType: "task_correction" }],
    attachments: mergedAttachments,
    latestCorrectionAt: new Date().toISOString(),
    latestCorrectionSummary: message.slice(0, 500),
  });
  await auditFor(env, next).write(buildEventEnvelope(next, "task.message.correction.injected", {
    messageLength: message.length, attachmentCount: attachments.length,
  }));
  const active = progress.currentStep;
  return json({
    kind: "running_correction", taskId, status: next.status, task: next, progress,
    reply: "后续执行要求已更新为：「" + message + "」。当前步骤「" + active + "」不会被改写；执行器会在下一次读取任务要求时应用这条补充。" + formatProgress(progress),
  }, 202);
}
