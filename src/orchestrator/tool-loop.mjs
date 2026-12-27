import { callGithubMcpTool } from "../tools/github.mjs";
import {
  buildTerminalToolSpec,
  mountMcpTools,
  normalizePrArgs,
  parseMcpToolObject,
  requiredCapabilityForTool,
  summarizeToolPayload,
} from "../tools/mcp-catalog.mjs";
import { updateTaskRecord, getTaskRecord } from "../workflow/task-store.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { isReadOnlyCommandBatch, validateCommandBatch } from "../workspace/command-policy.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { authorize } from "./principal.mjs";
import { buildPendingAction } from "./pending-action.mjs";
import { commandNeedsImpactConfirmation, isDeploymentCommand } from "./command-confirmation.mjs";
import { buildApprovalCard } from "./approval-card.mjs";
import { json } from "../shared/http.mjs";
import {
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
import { ensureCallIds, foldToolCalls, TurnReadCache } from "./tool-loop-dedup.mjs";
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
    "规则：1.闲聊/通用问答直接答，不调工具。2.查 PR/分支/文件/Issue/CI 直接调工具取真实数据，勿编造。3.只读查询优先用 direct 工具（list_branches/get_branch/list_commits/get_commit/compare_commits/list_directory/get_file_range 等），不要为 git branch/log/show/diff/ls/cat 这类只读命令调 workspace_exec；仅当 direct 工具覆盖不了（如 git status、grep、测试）才用 workspace_exec 只读命令，无需批准。相同只读调用不要重复发。4.写操作/部署/变更命令直接调工具触发批准卡片，未经批准与执行结果勿称已完成。5.仅存在真歧义时简短自然追问，不用菜单话术。",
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
  const readCache = new TurnReadCache();
  let staleRounds = 0;
  const augmentContent = (content, extra) => {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return JSON.stringify({ ...parsed, ...extra });
      return JSON.stringify({ ...extra, result: parsed });
    } catch { return JSON.stringify({ ...extra, output: String(content || "") }); }
  };
  // Fan a folded group's single result out to each duplicate tool_call_id.
  const fanoutDuplicates = async (group, msgStart, execStart, modelMs) => {
    if (!group.duplicates.length) return;
    const primaryMsg = messages.slice(msgStart).find((m) => m.role === "tool" && m.tool_call_id === group.call.id);
    const primaryEntry = executedCalls.slice(execStart).find((e) => e.toolCallId === group.call.id);
    if (!primaryMsg || !primaryEntry) return;
    for (const dup of group.duplicates) {
      messages.push({ role: "tool", tool_call_id: dup.id, name: primaryMsg.name, content: augmentContent(primaryMsg.content, { deduplicated: true, note: "与本轮相同调用已折叠，未重复执行，复用其结果。" }) });
      executedCalls.push({ ...primaryEntry, toolCallId: dup.id, deduplicated: true, durationMs: 0, modelMs });
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.deduplicated", data: { toolCallId: dup.id, tool: primaryMsg.name, ok: primaryEntry.ok, deduplicated: true, sourceToolCallId: group.call.id, durationMs: 0, model_ms: modelMs } },
        { type: "tool.call.finished", data: { toolCallId: dup.id, tool: primaryMsg.name, ok: primaryEntry.ok, deduplicated: true, durationMs: 0, model_ms: modelMs } },
      ]);
      await safeAudit(env, targetTask, "tool.call.deduplicated", { tool_call_id: dup.id, tool_name: primaryMsg.name, source_tool_call_id: group.call.id, deduplicated: true });
    }
  };
  let finalReply = "";
  let modelUsed = null;
  let lastPrResult = null;
  let evidenceMeta = null;
  let terminalFailure = null, mountEventEmitted = false;
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    if (await checkCancelled()) break; let detail;
    const modelStartedMs = Date.now();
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
    const modelMs = Date.now() - modelStartedMs;
    modelUsed = provider?.lastUsed || modelUsed || (detail?.provider ? { provider: detail.provider, model: detail.model } : null);
    const toolCalls = ensureCallIds(detail?.tool_calls, { turnId: turnId || targetTask.taskId, round });

    if (!toolCalls.length) {
      const candidateReply = String(detail?.text || "").trim();
      const gated = await enforceExecutionEvidence({ env, task: targetTask, reply: candidateReply, afterSeq: turnStartSeq });
      finalReply = gated.reply;
      evidenceMeta = { blocked: gated.blocked, reason: gated.reason, evidence: gated.evidence };
      break;
    }

    if (!mountEventEmitted && toolCache.status !== "hit") { mountEventEmitted = true; await emitThreadEvents(env, targetTask, [{ type: "tool.mounted", data: { count: allTools.length, tools: allTools.slice(0, 40).map((t) => t.name), cache: toolCache.status, advertisedCount: mountDiagnostics.advertisedCount, mountedCount: mountDiagnostics.mountedCount, duplicateTools: mountDiagnostics.duplicateTools, filteredTools: mountDiagnostics.filteredTools, missingRequired: mountDiagnostics.missingRequired } }]); }
    messages.push({ role: "assistant", content: detail?.text || "", tool_calls: toolCalls });
    const groups = foldToolCalls(toolCalls);
    let roundCacheHits = 0;
    for (const group of groups) {
      const call = group.call;
      const msgStart = messages.length, execStart = executedCalls.length;
      let cacheKey = null;
      try {
      if (await checkCancelled()) break;
      const toolName = String(call?.name || "").trim();
      const callId = String(call?.id || "");
      const spec = toolMap.get(toolName);
      // Turn read-cache lookup (read MCP tools + read-only workspace_exec).
      if (spec) {
        let readArgs = null;
        if (toolName === "workspace_exec") {
          const cmds0 = (Array.isArray(call.arguments?.commands) ? call.arguments.commands : (call.arguments?.command ? [call.arguments.command] : [])).map(String).filter(Boolean);
          const check0 = validateCommandBatch(cmds0);
          if (check0.ok && !isDeploymentCommand(cmds0[0] || "") && isReadOnlyCommandBatch(check0.commands)) readArgs = { commands: cmds0 };
        } else if (spec.access === "read") {
          readArgs = normalizePrArgs(toolName, call.arguments, repo);
        }
        if (readArgs) {
          cacheKey = readCache.key({ userId: user.userId, repo, branch: boundBranch || "main", tool: toolName, args: readArgs });
          const hit = readCache.get(cacheKey);
          if (hit) {
            roundCacheHits += 1;
            const noProgress = hit.hits >= 2;
            messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: augmentContent(hit.content, { deduplicated: true, cached: true, ...(noProgress ? { noProgress: true } : {}), note: "复用本轮先前相同只读调用的结果，未重新执行。" + (noProgress ? "重复请求无新信息，请基于已有结果作答，不要再调用相同工具。" : "") }) });
            executedCalls.push({ ...hit.entry, toolCallId: callId, deduplicated: true, cached: true, durationMs: 0, modelMs });
            await emitThreadEvents(env, targetTask, [
              { type: "tool.call.deduplicated", data: { toolCallId: callId, tool: toolName, ok: true, deduplicated: true, cached: true, sourceToolCallId: hit.entry.toolCallId, durationMs: 0, model_ms: modelMs } },
              { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: true, deduplicated: true, cached: true, durationMs: 0, model_ms: modelMs } },
            ]);
            await safeAudit(env, targetTask, "tool.call.deduplicated", { tool_call_id: callId, tool_name: toolName, source_tool_call_id: hit.entry.toolCallId, deduplicated: true, cached: true });
            continue;
          }
        }
      }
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
            const { res, execBranch, output, executionPath, durationMs } = await raceCancel(runReadOnlyWorkspaceExec({
              env, user, repo, targetTask, boundBranch, callId, commands: cmds, executeWorkspace, callTool, runnerDispatch, signal: abortController.signal, turnId, modelMs,
            }));
            executedCalls.push({ toolCallId: callId, tool: toolName, args: { commands: cmds }, ok: Boolean(res?.ok), readOnly: true, result: output.slice(0, 500), access: "read", executionPath, durationMs, modelMs, ...(res?.deduplicated ? { deduplicated: true } : {}) });
            const toolError = res?.error || res?.status || "exec_failed";
            messages.push({
              role: "tool", tool_call_id: callId, name: toolName,
              content: JSON.stringify({ ok: Boolean(res?.ok), terminal: !res?.ok, retryable: false, readOnly: true, branch: execBranch, status: res?.status || "", output, run_url: res?.run_url || null, error: res?.ok ? null : toolError, executionPath, durationMs, ...(res?.deduplicated ? { deduplicated: true } : {}), ...(res?.branch_fallback ? { branchFallback: res.branch_fallback } : {}) }),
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
        readCache.invalidate();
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
        readCache.invalidate();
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
      const readStartedMs = Date.now();
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.started", data: { toolCallId: callId, tool: toolName, read_only: true, execution_path: "direct_api", args: summarizeToolPayload(normalizedArgs, 400) } },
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
          { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: true, read_only: true, execution_path: "direct_api", durationMs: Date.now() - readStartedMs, model_ms: modelMs, target: readTarget, ...(readOutcome ? { outcome: readOutcome } : {}), result: preview } },
        ]);
        if (/^(?:write_file|create_file|update_file|patch_file|edit_file)$/i.test(toolName) && (normalizedArgs?.path || parsed?.path) && (normalizedArgs?.content || parsed?.content)) generatedFiles.push({ path: String(parsed?.path || normalizedArgs?.path), name: String(parsed?.path || normalizedArgs?.path).split("/").pop(), content: String(parsed?.content || normalizedArgs?.content).slice(0, 50000), ...(typeof parsed?.additions === "number" ? { additions: parsed.additions } : {}), ...(typeof parsed?.deletions === "number" ? { deletions: parsed.deletions } : {}) });
        executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: true, result: preview, access: "read", executionPath: "direct_api", durationMs: Date.now() - readStartedMs, modelMs });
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
      } finally {
        // Cache successful reads; fan folded duplicates out to their ids.
        const entry = executedCalls.slice(execStart).find((e) => e.toolCallId === call.id);
        const msg = messages.slice(msgStart).find((m) => m.role === "tool" && m.tool_call_id === call.id);
        if (cacheKey && entry?.ok && msg) readCache.set(cacheKey, { content: msg.content, entry });
        await fanoutDuplicates(group, msgStart, execStart, modelMs);
      }
    }
    if (groups.length && roundCacheHits === groups.length) {
      staleRounds += 1;
      if (staleRounds === 1) messages.push({ role: "user", content: "[系统] 上述只读结果与本轮先前完全相同，无新进展。请直接基于已有结果作答，不要再调用相同工具。" });
      if (staleRounds >= 2 && !terminalFailure && !cancelled) { finalReply = "相同只读调用已重复多次且无新信息，已停止重复执行；请基于已返回的结果判断，或换一个查询方式。"; break; }
    } else staleRounds = 0;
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

export { executeApprovedMcpWrite } from "./tool-loop-write.mjs";
