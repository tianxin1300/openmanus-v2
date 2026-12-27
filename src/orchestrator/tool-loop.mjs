import { callGithubMcpTool } from "../tools/github.mjs";
import {
  assertWriteCompletionEvidence,
  buildTerminalToolSpec,
  classifyMcpTool,
  mountMcpTools,
  normalizePrArgs,
  parseMcpToolObject,
  requiredCapabilityForTool,
  summarizeToolPayload,
  verifyMcpWriteReadback,
} from "../tools/mcp-catalog.mjs";
import { updateTaskRecord, getTaskRecord } from "../workflow/task-store.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { isReadOnlyCommandBatch, validateCommandBatch } from "../workspace/command-policy.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { authorize } from "./principal.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { buildPendingAction } from "./pending-action.mjs";
import { commandNeedsImpactConfirmation, isDeploymentCommand } from "./command-confirmation.mjs";
import { buildApprovalCard } from "./approval-card.mjs";
import { json } from "../shared/http.mjs";
import {
  READBACK_TOOL_MAP,
  emitThreadEvents,
  extractReadOutcome,
  extractTargetMeta,
  safeAudit,
  summarizePrResult,
  prObjectFromReadback,
  runReadOnlyWorkspaceExec,
} from "./tool-loop-helpers.mjs";
import { getLatestEventSeq, enforceExecutionEvidence } from "./evidence-gate.mjs";
import { raceWithCancel } from "./cancel-race.mjs";
export { emitThreadEvents };
const MAX_TOOL_ROUNDS = 6;
// Single agent loop: mount all allowed tools on every turn and let the model decide.
export function shouldMountChatTools() {
  return true;
}
export async function runChatToolLoop({
  env,
  user,
  repo,
  chatTask,
  canonicalThread,
  provider,
  message,
  historyMsgs = [],
  continuityBlock = "",
  boundBranch = null,
  boundPayload = {},
  persist,
  listSpecs,
  callTool = callGithubMcpTool,
  executeWorkspace = executeWorkspaceTool,
  runnerDispatch = null,
  turnId = null,
}) {
  const targetTask = canonicalThread || chatTask;
  const abortController = new AbortController(); let cancelled = false;
  const checkCancelled = async () => {
    if (cancelled) return true;
    if (!targetTask?.taskId || !env?.TASKS || !repo) return false; const fresh = await getTaskRecord(env, user.userId, repo, targetTask.taskId).catch(() => null);
    if (fresh?.status === "CANCELLED") { cancelled = true; abortController.abort(); }
    return cancelled;
  };
  const raceCancel = (promise) => raceWithCancel(promise, checkCancelled);
  const mounted = await mountMcpTools(env, listSpecs ? { listSpecs } : undefined);
  if (!mounted.ok) {
    await emitThreadEvents(env, targetTask, [
      { type: "tool.mount.failed", data: { error: mounted.error, message: mounted.message } },
    ]);
    await safeAudit(env, targetTask, "mcp.tools.mount_failed", { error: mounted.error });
    const saved = await persist({ reply: mounted.message, kind: "chat", thread: canonicalThread, modelUsed: null, pendingAction: null });
    return json({
      kind: "chat",
      error: mounted.error,
      message: mounted.message,
      reply: mounted.message,
      toolsMounted: false,
      toolMountFailed: true,
      toolMountError: mounted.error,
      modelUsed: null,
      ...boundPayload,
      ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
    }, 503);
  }
  const toolCache = env.TURN_METRICS?.toolListCache || { status: "unknown" }, allTools = [...mounted.tools, buildTerminalToolSpec()];
  const toolMap = new Map(mounted.toolMap);
  toolMap.set("workspace_exec", allTools[allTools.length - 1]);
  const mountDiagnostics = mounted.diagnostics || { advertisedCount: mounted.tools.length, mountedCount: mounted.tools.length, duplicateTools: [], filteredTools: [], missingRequired: [] };
  await safeAudit(env, targetTask, "mcp.tools.mounted", { count: allTools.length, cache: toolCache.status, diagnostics: mountDiagnostics });
  const sysPrompt = [
    "你是 OpenManus 工程助手，已挂载 my-github-mcp 工具与 workspace_exec。当前仓库：" + (repo || "未选择") + (boundBranch ? "；分支：" + boundBranch : "；默认分支：main") + "。",
    "规则：1.闲聊/通用问答直接答，不调工具。2.查 PR/分支/文件/Issue/CI 直接调工具取真实数据，勿编造。3.只读命令（git branch/status/diff、ls、cat）直接调 workspace_exec，无需批准。4.写操作/部署/变更命令直接调工具触发批准卡片，未经批准与执行结果勿称已完成。5.仅存在真歧义时简短自然追问，不用菜单话术。",
    "6.全程说人话：动手前先简短说打算做什么，关键节点插一句进展，干完用自然语言汇报结果和判断；严禁模板复述句式，严禁把原始输出/大段日志/ANSI 贴进正文（完整日志收在折叠摘要行里）。7.生成文档/文件时只用自然语言概述，严禁把整篇文档正文贴进回复（文件以附件卡挂正文下方）。",
    continuityBlock ? "\n上下文：\n" + continuityBlock : "",
  ].filter(Boolean).join("\n");
  const messages = [
    { role: "system", content: sysPrompt },
    ...historyMsgs,
    { role: "user", content: message },
  ];
  const turnStartSeq = await getLatestEventSeq(env, targetTask);
  const executedCalls = [], generatedFiles = [];
  let finalReply = "";
  let modelUsed = null;
  let lastPrResult = null;
  let evidenceMeta = null;
  let terminalFailure = null, mountEventEmitted = false;
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    if (await checkCancelled()) break; let detail;
    try {
      if (typeof provider?.completeDetailed === "function") {
        let roundOffset = 0;
        const onToken = async (delta) => {
          const text = String(delta || ""); if (!text) return;
          const offset = roundOffset; roundOffset += text.length;
          await emitThreadEvents(env, targetTask, [{ type: "assistant.delta", data: { text, turnId, round, offset } }]);
        };
        detail = await raceCancel(provider.completeDetailed(messages, { tools: allTools, timeoutMs: 30000, jsonMode: false, signal: abortController.signal, onToken }));
      } else {
        const text = await raceCancel(provider.complete(messages, { tools: allTools, timeoutMs: 30000, jsonMode: false, signal: abortController.signal }));
        detail = { text, tool_calls: [] };
      }
    } catch (err) {
      if (err instanceof Error && err.message === "task_cancelled") { cancelled = true; break; }
      throw err;
    }
    modelUsed = provider?.lastUsed || modelUsed || (detail?.provider ? { provider: detail.provider, model: detail.model } : null);
    const toolCalls = Array.isArray(detail?.tool_calls) ? detail.tool_calls : [];

    if (!toolCalls.length) {
      const candidateReply = String(detail?.text || "").trim();
      const gated = await enforceExecutionEvidence({ env, task: targetTask, reply: candidateReply, afterSeq: turnStartSeq });
      finalReply = gated.reply;
      evidenceMeta = { blocked: gated.blocked, reason: gated.reason, evidence: gated.evidence };
      break;
    }

    if (!mountEventEmitted && toolCache.status !== "hit") { mountEventEmitted = true; await emitThreadEvents(env, targetTask, [{ type: "tool.mounted", data: { count: allTools.length, tools: allTools.slice(0, 40).map((t) => t.name), cache: toolCache.status, advertisedCount: mountDiagnostics.advertisedCount, mountedCount: mountDiagnostics.mountedCount, duplicateTools: mountDiagnostics.duplicateTools, filteredTools: mountDiagnostics.filteredTools, missingRequired: mountDiagnostics.missingRequired } }]); }
    messages.push({ role: "assistant", content: detail?.text || "", tool_calls: toolCalls });

    for (const call of toolCalls) {
      if (await checkCancelled()) break;
      const toolName = String(call?.name || "").trim();
      const callId = String(call?.id || ("tc-" + crypto.randomUUID().slice(0, 8)));
      const spec = toolMap.get(toolName);
      if (!spec) {
        const errText = "tool_not_mounted:" + toolName;
        await emitThreadEvents(env, targetTask, [
          { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, error: errText } },
        ]);
        messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: errText }) });
        executedCalls.push({ toolCallId: callId, tool: toolName, ok: false, error: errText, access: "unknown" });
        continue;
      }

      if (toolName === "workspace_exec") {
        const rawCmds = Array.isArray(call.arguments?.commands) ? call.arguments.commands : (call.arguments?.command ? [call.arguments.command] : []);
        const cmds = rawCmds.map(String).filter(Boolean);
        const firstCmd = redactAllSecrets(cmds[0] || "", env);
        const deployCmd = isDeploymentCommand(firstCmd);
        const cmdCheck = deployCmd ? { ok: true, commands: [] } : validateCommandBatch(cmds);
        if (!cmdCheck.ok) {
          await emitThreadEvents(env, targetTask, [
            { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, error: cmdCheck.reason } },
          ]);
          executedCalls.push({ toolCallId: callId, tool: toolName, args: { commands: cmds }, ok: false, error: cmdCheck.reason, access: "workspace_exec" });
          messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: cmdCheck.reason, blockedCommand: cmdCheck.blockedCommand || "" }) });
          continue;
        }
        if (!deployCmd && isReadOnlyCommandBatch(cmdCheck.commands)) {
          try {
            const { res, execBranch, output } = await raceCancel(runReadOnlyWorkspaceExec({
              env, user, repo, targetTask, boundBranch, callId, commands: cmds, executeWorkspace, runnerDispatch, signal: abortController.signal,
            }));
            executedCalls.push({ toolCallId: callId, tool: toolName, args: { commands: cmds }, ok: Boolean(res?.ok), readOnly: true, result: output.slice(0, 500), access: "read" });
            const toolError = res?.error || res?.status || "exec_failed";
            messages.push({
              role: "tool", tool_call_id: callId, name: toolName,
              content: JSON.stringify({ ok: Boolean(res?.ok), terminal: !res?.ok, retryable: false, readOnly: true, branch: execBranch, status: res?.status || "", output, run_url: res?.run_url || null, error: toolError, ...(res?.branch_fallback ? { branchFallback: res.branch_fallback } : {}) }),
            });
            if (!res?.ok) {
              terminalFailure = "workspace_exec 执行失败（" + String(toolError).slice(0, 240) + "）。";
              break;
            }
            // Let the model summarize tool output naturally instead of dumping raw stdout templates.
          } catch (err) {
            if (err instanceof Error && err.message === "task_cancelled") { cancelled = true; break; }
            const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
            await emitThreadEvents(env, targetTask, [
              { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, readOnly: true, error: safeErr } },
            ]);
            executedCalls.push({ toolCallId: callId, tool: toolName, args: { commands: cmds }, ok: false, readOnly: true, error: safeErr, access: "read" });
            messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ ok: false, terminal: true, retryable: false, error: safeErr }) });
            terminalFailure = "workspace_exec 执行失败（" + safeErr + "）。";
          }
          if (terminalFailure) break;
          continue;
        }
        const highImpact = deployCmd || commandNeedsImpactConfirmation(firstCmd);
        const pendingAction = buildPendingAction({
          actionType: "command_confirmation",
          knownParams: { repo, branch: boundBranch, command: firstCmd, commands: cmds },
          missingSlots: ["approval"],
          question: "请通过批准卡片确认是否执行该命令。",
        });
        const approvalCard = buildApprovalCard({ pendingAction, toolName, repo, branch: boundBranch, command: firstCmd, commands: cmds, highImpact });
        pendingAction.highImpact = highImpact;
        pendingAction.approvalCard = approvalCard;
        await emitThreadEvents(env, targetTask, [
          { type: "tool.approval.requested", data: { toolCallId: callId, tool: toolName, command: firstCmd, approvalCard } },
        ]);
        const saved = await persist({ reply: approvalCard.summary, kind: "clarify", thread: canonicalThread, modelUsed, pendingAction });
        return json({
          kind: "clarify",
          reply: approvalCard.summary,
          question: approvalCard.summary,
          approvalCard,
          pendingAction,
          awaitingToolApproval: true,
          routeLane: "task",
          hasToolCalls: true,
          toolsMounted: true,
          toolCount: allTools.length, toolCache,
          toolCalls: executedCalls,
          modelUsed,
          ...boundPayload,
          ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
        });
      }

      const normalizedArgs = normalizePrArgs(toolName, call.arguments, repo);
      if (spec.access === "write_gated") {
        const pendingAction = buildPendingAction({
          actionType: "mcp_write_approval",
          knownParams: { toolName, args: normalizedArgs, repo: normalizedArgs.repo || repo, prNumber: normalizedArgs.pr_number || null, branch: boundBranch },
          missingSlots: ["approval"],
          question: "请通过批准卡片确认是否执行该写操作。",
        });
        const approvalCard = buildApprovalCard({ pendingAction, toolName, args: normalizedArgs, repo: normalizedArgs.repo || repo, branch: boundBranch, highImpact: spec.highImpact });
        pendingAction.highImpact = approvalCard.highImpact;
        pendingAction.approvalCard = approvalCard;
        await emitThreadEvents(env, targetTask, [
          { type: "tool.approval.requested", data: { toolCallId: callId, tool: toolName, args: summarizeToolPayload(normalizedArgs, 400), approvalCard } },
        ]);
        await safeAudit(env, targetTask, "mcp.write.approval_requested", { toolName, repo: normalizedArgs.repo || repo, prNumber: normalizedArgs.pr_number || null });
        const saved = await persist({ reply: approvalCard.summary, kind: "clarify", thread: canonicalThread, modelUsed, pendingAction });
        return json({
          kind: "clarify",
          reply: approvalCard.summary,
          question: approvalCard.summary,
          approvalCard,
          pendingAction,
          awaitingToolApproval: true,
          routeLane: "task",
          hasToolCalls: true,
          toolsMounted: true,
          toolCount: allTools.length, toolCache,
          toolCalls: executedCalls,
          modelUsed,
          ...boundPayload,
          ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
        });
      }

      // Read-only MCP tool execution with full event stream trail.
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.started", data: { toolCallId: callId, tool: toolName, args: summarizeToolPayload(normalizedArgs, 400) } },
      ]);
      try {
        const cap = requiredCapabilityForTool(toolName);
        const resScope = { tenantId: user.userId, projectId: normalizedArgs.repo || repo, resourceId: targetTask.taskId };
        if (!authorize(user, cap, resScope).allowed) throw new Error("policy_denied:" + cap);
        const raw = await raceCancel(callTool(env, toolName, normalizedArgs, { user, task: targetTask, repo: normalizedArgs.repo || repo, requestId: callId }));
        const parsed = parseMcpToolObject(raw);
        if (raw?.isError || (parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof parsed.error === "string" && parsed.error)) {
          throw new Error(typeof parsed?.error === "string" && parsed.error ? parsed.error : summarizeToolPayload(parsed, 200) || "mcp_tool_error");
        }
        if (toolName === "get_pr") lastPrResult = parsed;
        const preview = summarizeToolPayload(parsed, 500);
        const readTarget = extractTargetMeta(normalizedArgs, repo);
        const readOutcome = extractReadOutcome(toolName, parsed, readTarget.pr_number);
        await emitThreadEvents(env, targetTask, [
          { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: true, target: readTarget, ...(readOutcome ? { outcome: readOutcome } : {}), result: preview } },
        ]);
        if (/^(?:write_file|create_file|update_file|patch_file|edit_file)$/i.test(toolName) && (normalizedArgs?.path || parsed?.path) && (normalizedArgs?.content || parsed?.content)) generatedFiles.push({ path: String(parsed?.path || normalizedArgs?.path), name: String(parsed?.path || normalizedArgs?.path).split("/").pop(), content: String(parsed?.content || normalizedArgs?.content).slice(0, 50000), ...(typeof parsed?.additions === "number" ? { additions: parsed.additions } : {}), ...(typeof parsed?.deletions === "number" ? { deletions: parsed.deletions } : {}) });
        executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: true, result: preview, access: "read" });
        messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify(parsed) });
      } catch (err) {
        if (err instanceof Error && err.message === "task_cancelled") { cancelled = true; break; }
        const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
        const readTarget = extractTargetMeta(normalizedArgs, repo);
        await emitThreadEvents(env, targetTask, [
          { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, target: readTarget, error: safeErr } },
        ]);
        executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: false, error: safeErr, access: "read" });
        messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: safeErr }) });
      }
    }
    if (cancelled || finalReply) break; if (terminalFailure) {
      finalReply = terminalFailure;
      break;
    }
  }

  if (cancelled) {
    const reply = "任务已停止：Agent 循环与在途工具调用已终止，不再继续执行后续步骤。已有文件改动仍保留在分支中，可从任务面板删除该记录。";
    await emitThreadEvents(env, targetTask, [{ type: "tool.call.finished", data: { toolCallId: "cancel-" + crypto.randomUUID().slice(0, 8), tool: "agent_loop", ok: false, error: "task_cancelled" } }]).catch(() => {});
    await safeAudit(env, targetTask, "task.cancelled", { executedToolCalls: executedCalls.length });
    let saved = null;
    try { saved = await persist({ reply, kind: "chat", thread: canonicalThread, modelUsed, pendingAction: null }); }
    catch { // DO rejects non-CANCELLED updates on a cancelled record; persist explicitly.
      try { const fresh = await getTaskRecord(env, user.userId, repo, targetTask.taskId).catch(() => null); if (fresh) saved = await updateTaskRecord(env, fresh, "CANCELLED", { messages: [...(fresh.messages || []), { role: "assistant", content: reply, at: new Date().toISOString() }], pendingAction: null }); }
      catch { /* record already terminal; the cancel itself is persisted */ }
    }
    return json({ kind: "chat", cancelled: true,
      reply,
      toolsMounted: true,
      toolCount: allTools.length,
      toolCalls: executedCalls,
      modelUsed,
      ...boundPayload,
      ...(saved ? { threadId: saved.taskId, threadStatus: saved.status || "CANCELLED", repo: saved.repo, task: saved, hasEvents: true } : {}),
    });
  }

  if (!finalReply) {
    finalReply = lastPrResult
      ? summarizePrResult(lastPrResult)
      : "已完成 " + executedCalls.length + " 轮工具调用，但模型未返回最终文字总结。";
  }

  const nextBoundPr = lastPrResult ? prObjectFromReadback(lastPrResult) : null;
  const saved = await persist({
    reply: finalReply,
    kind: "chat",
    thread: canonicalThread,
    modelUsed,
    pendingAction: null,
    ...(nextBoundPr ? { boundPr: nextBoundPr } : {}),
  });
  return json({
    kind: "chat",
    reply: finalReply,
    toolsMounted: true,
    toolCount: allTools.length, toolCache,
    toolCalls: executedCalls,
    ...(evidenceMeta?.blocked ? { evidenceBlocked: true, evidenceReason: evidenceMeta.reason } : {}),
    modelUsed,
    ...boundPayload,
    ...(nextBoundPr ? { boundPr: nextBoundPr } : {}),
    routeLane: executedCalls.length ? "task" : "chat",
    hasToolCalls: Boolean(executedCalls.length),
    ...(generatedFiles.length ? { generatedFiles } : {}),
    ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: Boolean(executedCalls.length) } : {}),
  });
}

export async function executeApprovedMcpWrite({
  env,
  user,
  repo,
  task,
  conversationThread,
  pendingAction,
  provider,
  boundPayload = {},
  persist,
  callTool = callGithubMcpTool,
}) {
  const targetTask = conversationThread || task;
  const toolName = String(pendingAction?.knownParams?.toolName || "").trim();
  const args = normalizePrArgs(toolName, pendingAction?.knownParams?.args || {}, repo);
  const targetRepo = args.repo || repo;
  if (!toolName || classifyMcpTool(toolName) === "forbidden") {
    return json({ error: "tool_forbidden", message: "该工具不允许在对话中执行。" }, 403);
  }
  const access = await githubAppAccess(env, user, targetRepo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "仓库授权校验未通过。" }, access.status || 403);
  const cap = requiredCapabilityForTool(toolName);
  const resource = { tenantId: user.userId, projectId: targetRepo, resourceId: targetTask.taskId };
  if (!authorize(user, cap, resource).allowed) {
    return json({ error: "policy_denied", message: "当前账号没有执行该写操作的权限。" }, 403);
  }

  const execCallId = "write-" + crypto.randomUUID().slice(0, 8);
  const writeTarget = extractTargetMeta(args, targetRepo);
  await emitThreadEvents(env, targetTask, [
    { type: "tool.approval.approved", data: { toolCallId: execCallId, tool: toolName, target: writeTarget, args: summarizeToolPayload(args, 400) } },
    { type: "tool.call.started", data: { toolCallId: execCallId, tool: toolName, target: writeTarget, args: summarizeToolPayload(args, 400) } },
  ]);

  let execResult;
  try {
    execResult = await callTool(env, toolName, args, { user });
    const parsedExec = parseMcpToolObject(execResult);
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: true, target: writeTarget, result: summarizeToolPayload(parsedExec, 500) } },
    ]);
  } catch (err) {
    const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: false, target: writeTarget, error: safeErr } },
    ]);
    const failReply = "写操作「" + toolName + "」执行失败，未完成：" + safeErr;
    const saved = await persist({ reply: failReply, kind: "chat", thread: targetTask, modelUsed: null, pendingAction: null });
    return json({
      kind: "chat", reply: failReply, verified: false, pendingAction: null, pendingActionCleared: true,
      ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
    }, 502);
  }

  const verifyCallId = "verify-" + crypto.randomUUID().slice(0, 8);
  let verification;
  try {
    const expectedVerifyTool = READBACK_TOOL_MAP[toolName] || null;
    if (expectedVerifyTool) {
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.started", data: { toolCallId: verifyCallId, parentToolCallId: execCallId, tool: expectedVerifyTool, target: writeTarget, args: summarizeToolPayload(args, 400) } },
      ]);
    }
    verification = await verifyMcpWriteReadback({ env, toolName, args, scope: { user }, callTool });
    if (verification.verifyTool) {
      const readOutcome = extractReadOutcome(verification.verifyTool, verification.data, writeTarget.pr_number);
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.finished", data: { toolCallId: verifyCallId, parentToolCallId: execCallId, tool: verification.verifyTool, ok: verification.verified, target: writeTarget, ...(readOutcome ? { outcome: readOutcome } : {}), result: summarizeToolPayload(verification.data, 500) } },
      ]);
    }
  } catch (err) {
    const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
    verification = { verified: false, verifyTool: "readback", data: null, summary: "回读验证异常：" + safeErr };
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: verifyCallId, parentToolCallId: execCallId, tool: "readback", ok: false, target: writeTarget, error: safeErr } },
    ]);
  }

  const gate = assertWriteCompletionEvidence({ toolName, execResult, verification });
  if (!gate.ok) {
    const reply = "写操作已调用但未通过回读验证，不能报告完成：" + verification.summary;
    const saved = await persist({ reply, kind: "chat", thread: targetTask, modelUsed: null, pendingAction: null });
    return json({
      kind: "chat", reply, verified: false, verificationError: gate.reason, pendingAction: null, pendingActionCleared: true,
      ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
    }, 502);
  }

  const readbackPr = toolName === "close_pr" || toolName === "merge_pr"
    ? prObjectFromReadback(verification.data, args.pr_number)
    : null;
  let reply = "";
  if (provider?.complete) {
    try {
      const drafted = await provider.complete([
        { role: "system", content: "根据真实执行和回读验证证据，用简短自然中文告知用户结果。若 verified 为 false 必须明确说明未回读，不得编造或宣称已验证通过。" },
        { role: "user", content: JSON.stringify({ toolName, args, executionOk: true, verified: Boolean(verification?.verified), verification: verification.summary, pr: readbackPr }) },
      ], { timeoutMs: 20000 });
      reply = String(drafted || "").trim();
    } catch { /* fall back to deterministic evidence reply */ }
  }
  if (!reply) reply = "已执行「" + toolName + "」。" + verification.summary;

  const clearedPr = toolName === "close_pr" && readbackPr?.state === "closed";
  if (clearedPr && targetTask?.taskId && env?.TASKS) {
    await updateTaskRecord(env, targetTask, null, { boundPr: null, inheritPr: null, pendingAction: null }).catch(() => {});
  }
  const isVerified = Boolean(verification?.verified);
  if (!isVerified && !reply.includes("未回读")) reply = reply + "（未回读）";
  await safeAudit(env, targetTask, isVerified ? "mcp.write.verified" : "mcp.write.unverified", { toolName, repo: targetRepo, prNumber: args.pr_number || null, verified: isVerified, unverifiedReason: verification?.unverifiedReason || null });

  const latestThread = targetTask?.taskId
    ? await getTaskRecord(env, user.userId, repo, targetTask.taskId).catch(() => targetTask)
    : targetTask;
  const saved = await persist({
    reply,
    kind: "chat",
    thread: latestThread,
    modelUsed: provider?.lastUsed || null,
    pendingAction: null,
    boundPr: clearedPr ? null : (readbackPr || undefined),
  });
  return json({
    kind: "chat",
    reply,
    verified: isVerified,
    ...(!isVerified ? { unverified: true, unverifiedReason: verification?.unverifiedReason || "readback_not_verified" } : {}),
    verification: { tool: verification.verifyTool, summary: verification.summary },
    pendingAction: null,
    pendingActionCleared: true,
    toolCalls: [
      { toolCallId: execCallId, tool: toolName, args, ok: true, access: "write_gated" },
      ...(verification.verifyTool ? [{ toolCallId: verifyCallId, tool: verification.verifyTool, ok: true, access: "read" }] : []),
    ],
    ...boundPayload,
    ...(clearedPr ? { boundPr: null, boundPrCleared: true } : readbackPr ? { boundPr: readbackPr } : {}),
    ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
  });
}