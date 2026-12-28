import { callGithubMcpTool } from "../tools/github.mjs";
import { buildTerminalToolSpec, mountMcpTools, normalizePrArgs, parseMcpToolObject, requiredCapabilityForTool, summarizeToolPayload } from "../tools/mcp-catalog.mjs";
import { updateTaskRecord, getTaskRecord } from "../workflow/task-store.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { commandPolicyHumanMessage, isReadOnlyCommandBatch, isServerOwnedGitCommand, validateCommandBatch } from "../workspace/command-policy.mjs";
import { resolveWriteBatchRound, roundHasWriteIntent as scanWriteIntent, rejectBlockedWriteBatch, rejectSickWriteCall, mcpCardWrites, extractEchoFileWrites, roundHasWriteCarrier, writeBatchRefusalAction, WRITE_BATCH_REGROUP_MESSAGE } from "./write-batch.mjs";
import { isValidBranchName, resolveWriteBranch } from "./branch-fallback.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { authorize } from "./principal.mjs";
import { buildPendingAction } from "./pending-action.mjs";
import { batchHasDeploymentCommand, commandBatchNeedsImpactConfirmation, isDeploymentCommand } from "./command-confirmation.mjs";
import { hasWriteBatchIntent, parseExplicitExecIntent, parseCommandFileWrite, SINGLE_FILE_WRITE_TOOLS, SERVER_BRANCH_TOOLS, validateModelFileWrites } from "./explicit-exec-intent.mjs";
import { taskBudget, budgetExceeded, budgetExceededReply, emitTurnStage } from "./task-budget.mjs";
import { isTaskLikeMessage } from "../providers/index.mjs";
import { explicitFileAlreadyExists } from "./explicit-write-batch.mjs";
import { buildApprovalCard } from "./approval-card.mjs";
import { batchTouchesInstructionFiles, buildApprovalBinding, buildFileWritePreviews } from "./approval-binding.mjs";
import { emitThreadEvents, extractReadOutcome, extractTargetMeta, safeAudit, summarizePrResult, prObjectFromReadback, runReadOnlyWorkspaceExec } from "./tool-loop-helpers.mjs";
import { getLatestEventSeq, enforceExecutionEvidence } from "./evidence-gate.mjs";
import { raceWithCancel } from "./cancel-race.mjs";
import { ensureCallIds, foldToolCalls } from "./tool-loop-dedup.mjs";
import { createDeltaQueue } from "./delta-queue.mjs";
import { explicitNarration, hasLandedWrite, isSlimReportRound, buildReportMessages, fallbackReplyAfterTools } from "./tool-loop-report.mjs";
import { humanizeToolError, isProviderError } from "./humanize-error.mjs";
import { upsertTurnMessage } from "./turn-messages.mjs"; import { buildFailureReport, finalizeAssistantReply, humanToolLabel } from "./write-report.mjs";
export { emitThreadEvents };
export function shouldMountChatTools() { return true; }
export async function runChatToolLoop({
  env, user, repo, chatTask, canonicalThread, provider, message, explicitMessage = null,
  historyMsgs = [], continuityBlock = "", boundBranch = null, boundPayload = {}, persist,
  listSpecs, callTool = callGithubMcpTool, executeWorkspace = executeWorkspaceTool,
  runnerDispatch = null, turnId = null, resume = null, maxRoundsThisStep = Infinity, budget: budgetInput = null,
}) {
  const targetTask = canonicalThread || chatTask;
  const abortController = new AbortController(); let cancelled = false;
  const checkCancelled = async () => {
    if (cancelled) return true;
    if (!targetTask?.taskId || !env?.TASKS || !repo) return false; const fresh = await getTaskRecord(env, user.userId, repo, targetTask.taskId).catch(() => null);
    if (fresh?.status === "CANCELLED" || (fresh?.chatTurn?.state === "cancelled" && fresh.chatTurn.turnId === turnId)) { cancelled = true; abortController.abort(); }
    return cancelled;
  };
  const raceCancel = (promise) => raceWithCancel(promise, checkCancelled);
  const turnStartedMs = Number(resume?.turnStartedMs) || Date.now();
  const timing = { mountMs: 0, modelMs: [], toolMs: 0 };
  const explicitExec = parseExplicitExecIntent(explicitMessage || message);
  const reportOnlyResume = hasLandedWrite(resume?.messages || []); // landed write: report only, no tools
  const mounted = explicitExec || reportOnlyResume ? { ok: true, tools: [], toolMap: new Map(), diagnostics: { advertisedCount: 0, mountedCount: 0, duplicateTools: [], filteredTools: [], missingRequired: [] } } : await mountMcpTools(env, listSpecs ? { listSpecs } : undefined);
  timing.mountMs = Date.now() - turnStartedMs;
  if (!mounted.ok) {
    await emitThreadEvents(env, targetTask, [
      { type: "tool.mount.failed", data: { error: mounted.error, detail: mounted.detail || "", message: mounted.message } },
    ]);
    await safeAudit(env, targetTask, "mcp.tools.mount_failed", { error: mounted.error });
    const saved = await persist({ reply: mounted.message, kind: "chat", thread: canonicalThread, modelUsed: null, pendingAction: null });
    return {
      outcome: "failed", httpStatus: 503, approvalCard: null, pendingAction: null, toolCalls: [],
      state: { messages: resume?.messages || [], executedCalls: resume?.executedCalls || [], round: resume?.round || 0, generatedFiles: resume?.generatedFiles || [], turnStartedMs },
      step: { round: resume?.round || 0, state: "failed", model: null, toolCalls: [], result: mounted.message, errorClass: mounted.error, durationMs: Date.now() - turnStartedMs, at: new Date().toISOString() },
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
    };
  }
  const toolCache = env.TURN_METRICS?.toolListCache || { status: "unknown" }, allTools = [...mounted.tools, buildTerminalToolSpec()];
  const writeBatchIntent = hasWriteBatchIntent(explicitMessage || message);
  const taskIntent = Boolean(explicitExec || writeBatchIntent || isTaskLikeMessage(explicitMessage || message)
    || (boundBranch && boundBranch !== "main") || boundPayload?.boundPr);
  const visibleTools = !taskIntent ? [] : allTools.filter((t) => !SERVER_BRANCH_TOOLS.has(t.name) && (!writeBatchIntent || !SINGLE_FILE_WRITE_TOOLS.has(t.name)));
  const toolMap = new Map(mounted.toolMap);
  toolMap.set("workspace_exec", allTools[allTools.length - 1]);
  const mountDiagnostics = mounted.diagnostics || { advertisedCount: mounted.tools.length, mountedCount: mounted.tools.length, duplicateTools: [], filteredTools: [], missingRequired: [] };
  if (!explicitExec) await safeAudit(env, targetTask, "mcp.tools.mounted", { count: allTools.length, cache: toolCache.status, diagnostics: mountDiagnostics });
  const sysPrompt = [
    "你是 OpenManus 工程助手，已挂载 my-github-mcp 工具与 workspace_exec。当前仓库：" + (repo || "未选择") + (boundBranch ? "；分支：" + boundBranch : "；默认分支：main") + "。",
    "先说人话，再干活：动手前用一句话说清打算做什么（例如「我先看一下这个 PR 的状态。」），关键节点插一句进展，干完直接说结果和判断（例如「当前在 main 分支，工作区是干净的。」）。严禁「执行完成」「输出结果是」或以「命令已完成」开头引出原始输出这类模板复述句式，严禁把原始输出/大段日志/ANSI 贴进正文（完整日志收在折叠摘要行里）。生成文档/文件时只用自然语言概述，严禁把整篇文档正文贴进回复（文件以附件卡挂正文下方）。",
    "规则：1.闲聊/通用问答直接答，不调工具。2.查 PR/分支/文件/Issue/CI 直接调工具取真实数据，勿编造。3.用户明确要求执行某条命令时（如直接发 git branch，或说执行/运行某命令），必须在本轮真实调用 workspace_exec 执行原命令，即使之前执行过、历史里有结果也必须重新执行，严禁凭记忆或历史结果作答；这条优先于 direct 工具偏好。4.非明确命令的只读查询优先用 direct 工具（list_branches/get_branch/list_commits/get_commit/compare_commits/list_directory/get_file_range 等）；direct 覆盖不了（如 git status、grep、测试）才用 workspace_exec 只读命令，无需批准。同一轮模型调用内不要重复发相同只读调用；跨轮重复请求必须重新真实执行。5.写操作/部署/变更命令、以及带 patch_blob_sha 的 workspace_exec，直接调工具触发批准卡片（卡面展示全部命令），未经批准与执行结果勿称已完成。6.写批必须一次 workspace_exec 调用把全部命令放进 commands 数组（例如建目录、写文件、git status 一次给全），严禁拆成多次调用逐条发，严禁在一条命令里用 &&、管道或重定向连接；每条命令是数组里的一个元素。服务端会把同轮拆碎的写调用合并成一张卡，但不要依赖合并。7.写批分支由服务端自动确定，不要问用户要不要建分支、不要在 main 上写；批准执行后的结果由服务端用固定的人话格式汇报，你不要自行填写分支、提交编号或检查结论，也不要在正文提内部工具名、命令或工程词，只用一句话说清打算做什么或已经确认了什么。8.仅存在真歧义时简短自然追问，不用菜单话术。",
    continuityBlock ? "\n上下文：\n" + continuityBlock : "",
  ].filter(Boolean).join("\n");
  const freshTurn = !resume?.messages?.length;
  const messages = freshTurn ? [
    { role: "system", content: sysPrompt },
    ...historyMsgs,
    { role: "user", content: message },
  ] : [...resume.messages];
  const turnStartSeq = Number.isSafeInteger(resume?.turnStartSeq) ? resume.turnStartSeq : await getLatestEventSeq(env, targetTask);
  const executedCalls = [...(resume?.executedCalls || [])], generatedFiles = [...(resume?.generatedFiles || [])];
  const deltaQueue = createDeltaQueue({ emit: (events) => emitThreadEvents(env, targetTask, events), turnId });
  const narration = resume?.narration ?? (explicitExec ? explicitNarration(explicitExec.commands, explicitExec.fileWrites) : "");
  let explicitCall = null;
  if (explicitExec) {
    explicitCall = {
      id: "tc-explicit-" + String(turnId || targetTask.taskId).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 48),
      name: "workspace_exec",
      arguments: { commands: explicitExec.commands, ...(explicitExec.fileWrites ? { fileWrites: explicitExec.fileWrites, source: explicitExec.source } : {}) },
      forcedExplicit: true,
    };
    if (freshTurn && explicitExec.fileWrites?.length && await explicitFileAlreadyExists({ env, user, repo, task: targetTask, branch: boundBranch && boundBranch !== "main" ? boundBranch : "main", fileWrites: explicitExec.fileWrites, callTool })) {
      const reply = "文件 " + explicitExec.fileWrites[0].path + " 已经存在，我没有合成这批写操作，也没有改动仓库；换个新路径再发，或者直接说要怎么改这个已有文件。";
      const saved = await persist({ reply, kind: "chat", thread: canonicalThread, modelUsed: null, pendingAction: null });
      return { outcome: "done", httpStatus: 200, kind: "chat", reply, approvalCard: null, pendingAction: null, toolsMounted: false, hasToolCalls: false, toolCalls: [], modelUsed: null, state: { messages, executedCalls, round: 0, generatedFiles, turnStartedMs, narration, turnStartSeq }, step: { round: 0, state: "done", model: null, toolCalls: [], result: reply, durationMs: Date.now() - turnStartedMs, at: new Date().toISOString() }, ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved } : {}) };
    }
    if (freshTurn) await deltaQueue.narrate(narration, 0);
    if (freshTurn) await safeAudit(env, targetTask, "tool.call.forced_explicit", { tool_call_id: explicitCall.id, tool_name: "workspace_exec", commands: explicitExec.commands, ...(explicitExec.fileWrites ? { fileWrites: explicitExec.fileWrites.map((w) => ({ path: w.path, bytes: new TextEncoder().encode(w.content).length })), source: explicitExec.source } : {}) });
  }
  const augmentContent = (content, extra) => {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return JSON.stringify({ ...parsed, ...extra });
      return JSON.stringify({ ...extra, result: parsed });
    } catch { return JSON.stringify({ ...extra, output: String(content || "") }); }
  };
  const fanoutDuplicates = async (group, msgStart, execStart, modelMs) => {
    if (!group.duplicates.length) return;
    const primaryMsg = messages.slice(msgStart).find((m) => m.role === "tool" && m.tool_call_id === group.call.id);
    const primaryEntry = executedCalls.slice(execStart).find((e) => e.toolCallId === group.call.id);
    if (!primaryEntry) return;
    for (const dup of group.duplicates) {
      if (primaryMsg) messages.push({ role: "tool", tool_call_id: dup.id, name: primaryMsg.name, content: augmentContent(primaryMsg.content, { deduplicated: true, note: "与本轮相同调用已折叠，未重复执行，复用其结果。" }) });
      executedCalls.push({ ...primaryEntry, toolCallId: dup.id, deduplicated: true, durationMs: 0, modelMs });
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.deduplicated", data: { toolCallId: dup.id, tool: primaryEntry.tool, ok: primaryEntry.ok, deduplicated: true, sourceToolCallId: group.call.id, durationMs: 0, model_ms: modelMs, ...(primaryEntry.args?.commands ? { commands: primaryEntry.args.commands } : {}) } },
        { type: "tool.call.finished", data: { toolCallId: dup.id, tool: primaryEntry.tool, ok: primaryEntry.ok, deduplicated: true, durationMs: 0, model_ms: modelMs, ...(primaryEntry.args?.commands ? { commands: primaryEntry.args.commands } : {}), result: "与本轮相同调用已折叠，未重复执行，复用其结果。" } },
      ]);
      await safeAudit(env, targetTask, "tool.call.deduplicated", { tool_call_id: dup.id, tool_name: primaryEntry.tool, source_tool_call_id: group.call.id, deduplicated: true });
    }
  };
  let finalReply = "";
  let modelUsed = resume?.modelUsed || null;
  let lastPrResult = resume?.lastPrResult || null;
  let curRound = resume?.round || 0, curToolCalls = [], curExecStart = executedCalls.length, curRoundStartedMs = Date.now();
  const stateSnapshot = (nextRound) => ({ messages, executedCalls, round: nextRound, generatedFiles, turnStartedMs, modelUsed, lastPrResult, narration, turnStartSeq });
  const stepRecord = (state, extra = {}) => ({ round: curRound, state, model: modelUsed, toolCalls: curToolCalls.map((c) => ({ id: c.id || "", name: c.name || "", arguments: c.arguments ?? null })), result: executedCalls.slice(curExecStart).map((c) => c.result || c.error || (c.awaitingApproval ? "awaiting_approval" : "")).filter(Boolean).join("\n").slice(0, 2000), ...(extra.errorClass ? { errorClass: extra.errorClass } : {}), durationMs: Date.now() - curRoundStartedMs, at: new Date().toISOString() });
  let evidenceMeta = null;
  let terminalFailure = null, terminalErrorCode = null, mountEventEmitted = false;
  const budget = { ...taskBudget(env, budgetInput), baseRound: Number(budgetInput?.baseRound) || 0, baseToolCalls: Number(budgetInput?.baseToolCalls) || 0, activeMsAtStart: Number(budgetInput?.activeMsAtStart) || 0, segmentStartedAt: Number(budgetInput?.segmentStartedAt) || Date.now() };
  const maxRoundAbs = budget.baseRound + budget.maxRounds, budgetCheck = () => budgetExceeded({ round: curRound, budgetBaseRound: budget.baseRound, executedCalls, budgetBaseToolCalls: budget.baseToolCalls, budgetActiveMs: budget.activeMsAtStart, budgetSegmentStartedAt: budget.segmentStartedAt, steps: [] }, budget);
  const startRound = Math.max(0, Number(resume?.round) || 0);
  const endRound = Math.min(maxRoundAbs, startRound + Math.max(1, maxRoundsThisStep));
  for (let round = startRound; round < endRound; round += 1) {
    curRound = round; curToolCalls = []; curExecStart = executedCalls.length; curRoundStartedMs = Date.now();
    if (await checkCancelled()) break; let detail;
    const roundCheck = budgetCheck(); if (roundCheck?.exceeded.some((e) => e.limit === "maxDurationMs")) { terminalFailure = budgetExceededReply(roundCheck); terminalErrorCode = "task_budget_exceeded"; break; }
    if (taskIntent && !explicitExec) await emitTurnStage(emitThreadEvents, env, targetTask, "model_generating", turnStartedMs, budget);
    const modelStartedMs = Date.now();
    const slimRound = round > 0 && (hasLandedWrite(messages) || isSlimReportRound({ explicitExec, executedCalls }));
    try {
      if (explicitExec && round === 0) {
        detail = { text: "", tool_calls: [explicitCall] };
      } else if (explicitExec && !provider) {
        detail = { text: "", tool_calls: [] };
      } else if (typeof provider?.completeDetailed === "function") {
        detail = await raceCancel(provider.completeDetailed(
          slimRound ? buildReportMessages(messages) : messages,
          slimRound
            ? { maxTokens: 384, timeoutMs: 30000, jsonMode: false, reasoningEffort: "low", signal: abortController.signal, onToken: deltaQueue.onToken(round) }
            : { tools: visibleTools, timeoutMs: 30000, jsonMode: false, signal: abortController.signal, onToken: deltaQueue.onToken(round) },
        ));
      } else {
        const text = await raceCancel(provider.complete(
          slimRound ? buildReportMessages(messages) : messages,
          slimRound ? { maxTokens: 384, timeoutMs: 30000, jsonMode: false, signal: abortController.signal } : { tools: visibleTools, timeoutMs: 30000, jsonMode: false, signal: abortController.signal },
        ));
        detail = { text, tool_calls: [] };
      }
    } catch (err) {
      await deltaQueue.flush();
      if (err instanceof Error && err.message === "task_cancelled") { cancelled = true; break; }
      const doneCalls = executedCalls.filter((call) => !call.awaitingApproval);
      if (doneCalls.length && isProviderError(err)) {
        console.error("provider_report_failed", JSON.stringify({ code: err.code || "", detail: String(err.detail || err.message || "").slice(0, 300), attemptCount: err.attemptCount || 0 }));
        finalReply = fallbackReplyAfterTools({ executedCalls, narration }) + "\n\n" + humanizeToolError(err).humanMessage;
        break;
      }
      err.chatStep = stepRecord("failed", { errorClass: err.code || err.message || "provider_error" });
      err.chatState = stateSnapshot(round);
      throw err;
    }
    await deltaQueue.flush();
    const modelMs = Date.now() - modelStartedMs;
    timing.modelMs.push(modelMs);
    modelUsed = provider?.lastUsed || modelUsed || (detail?.provider ? { provider: detail.provider, model: detail.model } : null);
    let toolCalls = slimRound ? [] : ensureCallIds(detail?.tool_calls, { turnId: turnId || targetTask.taskId, round });
    curToolCalls = toolCalls;
    if (!toolCalls.length) {
      const refusal = cancelled ? null : writeBatchRefusalAction({ writeBatchIntent, explicitExec, messages, executedCalls });
      if (refusal === "regroup" && round + 1 < maxRoundAbs) {
        messages.push({ role: "assistant", content: String(detail?.text || "") }, { role: "user", content: WRITE_BATCH_REGROUP_MESSAGE });
        await safeAudit(env, targetTask, "tool.call.write_batch_regroup_forced", { round });
        if (round + 1 >= endRound) return { outcome: "suspended", httpStatus: 202, kind: "chat", reply: "", approvalCard: null, pendingAction: null, modelUsed, toolCalls: executedCalls, toolsMounted: true, toolCount: allTools.length, toolCache, hasToolCalls: Boolean(executedCalls.length), routeLane: "task", generatedFiles, state: stateSnapshot(round + 1), step: stepRecord("model_turn"), ...boundPayload };
        continue;
      }
      if (refusal) { terminalFailure = buildFailureReport({ what: "这次没做成：我没能把要写的内容整理成一张确认卡，所以文件没有写进去。", repoChanged: false, next: "点重试，我会从这一步接着来；也可以把文件路径和内容再发一次。" }); terminalErrorCode = "write_batch_no_card"; break; }
      const candidateReply = String(detail?.text || "").trim();
      const gated = await enforceExecutionEvidence({ env, task: targetTask, reply: candidateReply, afterSeq: turnStartSeq });
      finalReply = narration && gated.reply && !gated.reply.startsWith(narration)
        ? narration + "\n\n" + gated.reply
        : gated.reply;
      evidenceMeta = { blocked: gated.blocked, reason: gated.reason, evidence: gated.evidence };
      break;
    }
    if (!mountEventEmitted && toolCache.status !== "hit") { mountEventEmitted = true; await emitThreadEvents(env, targetTask, [{ type: "tool.mounted", data: { count: allTools.length, tools: allTools.slice(0, 40).map((t) => t.name), cache: toolCache.status, advertisedCount: mountDiagnostics.advertisedCount, mountedCount: mountDiagnostics.mountedCount, duplicateTools: mountDiagnostics.duplicateTools, filteredTools: mountDiagnostics.filteredTools, missingRequired: mountDiagnostics.missingRequired } }]); }
    messages.push({ role: "assistant", content: detail?.text || "", tool_calls: toolCalls });
    const toolStartedMs = Date.now();
    if (taskIntent) await emitTurnStage(emitThreadEvents, env, targetTask, "validating", turnStartedMs, budget);
    const groups = foldToolCalls(toolCalls);
    const writeFragments = [];
    const roundHasWriteIntent = scanWriteIntent(groups, { validateCommandBatch, isReadOnlyCommandBatch, parseEchoFileWrite: parseCommandFileWrite });
    const hasWriteCarrier = roundHasWriteCarrier(groups);
    const blockedWriteCommands = [];
    for (const group of groups) {
      const callCheck = budgetCheck();
      if (callCheck?.exceeded.some((e) => e.limit === "maxToolCalls")) { terminalFailure = budgetExceededReply(callCheck); terminalErrorCode = "task_budget_exceeded"; break; }
      const call = group.call;
      const msgStart = messages.length, execStart = executedCalls.length;
      try {
      if (await checkCancelled()) break;
      const toolName = String(call?.name || "").trim();
      const callId = String(call?.id || "");
      const spec = toolMap.get(toolName);
      if (!spec) {
        const errText = "tool_not_mounted:" + toolName;
        await emitThreadEvents(env, targetTask, [
          { type: "tool.call.started", data: { toolCallId: callId, tool: toolName } },
          { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, durationMs: 0, error: errText } },
        ]);
        messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: errText }) });
        executedCalls.push({ toolCallId: callId, tool: toolName, ok: false, error: errText, access: "unknown" });
        continue;
      }
      if (toolName === "workspace_exec") {
        const execStartedMs = Date.now();
        const rawArgs = call.arguments && typeof call.arguments === "object" ? call.arguments : {};
        const allowedKeys = ["commands", "patch_blob_sha", "timeout_ms", "fileWrites", "source"];
        const unknownKeys = Object.keys(rawArgs).filter((k) => !allowedKeys.includes(k));
        let fileWrites = rawArgs.fileWrites === undefined ? null : validateModelFileWrites(rawArgs.fileWrites);
        let source = call.forcedExplicit && rawArgs.source === "explicit_write_batch" && fileWrites ? "explicit_write_batch" : null;
        let cmds = (Array.isArray(rawArgs.commands) ? rawArgs.commands : []).map((c) => String(c)).filter(Boolean);
        const echoExtract = extractEchoFileWrites(cmds, fileWrites, parseCommandFileWrite);
        cmds = echoExtract.cmds;
        if (echoExtract.fileWrites) { fileWrites = echoExtract.fileWrites; if (echoExtract.source) source = echoExtract.source; }
        let strippedOwnedGit = false;
        if (fileWrites?.length || hasWriteCarrier) {
          const kept = cmds.filter((c) => !isServerOwnedGitCommand(c));
          strippedOwnedGit = kept.length !== cmds.length;
          cmds = kept.length ? kept : (fileWrites?.length && !echoExtract.source ? ["git status"] : kept);
        }
        const patchBlobSha = typeof rawArgs.patch_blob_sha === "string" && rawArgs.patch_blob_sha ? rawArgs.patch_blob_sha : null;
        const timeoutMs = rawArgs.timeout_ms === undefined ? null : Number(rawArgs.timeout_ms);
        const execArgs = { commands: cmds, ...(patchBlobSha ? { patch_blob_sha: patchBlobSha } : {}), ...(fileWrites ? { fileWrites, source } : {}), ...(timeoutMs !== null ? { timeout_ms: timeoutMs } : {}) };
        const argError = unknownKeys.length ? "workspace_exec_unknown_argument:" + unknownKeys.join(",")
          : (!Array.isArray(rawArgs.commands) || !rawArgs.commands.length) && !fileWrites && !strippedOwnedGit ? "workspace_exec_commands_required"
          : rawArgs.fileWrites !== undefined && !fileWrites ? "invalid_file_writes"
          : patchBlobSha && !/^[0-9a-f]{40}$/.test(patchBlobSha) ? "invalid_patch_blob_sha"
          : timeoutMs !== null && (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) ? "invalid_timeout_ms"
          : null;
        const soleDeploy = cmds.length === 1 && isDeploymentCommand(cmds[0]) && !patchBlobSha;
        const cmdCheck = argError ? { ok: false, reason: argError }
          : soleDeploy ? { ok: true, commands: cmds.map((command) => ({ command })), commandStrings: cmds }
          : !cmds.length && (fileWrites || strippedOwnedGit) ? { ok: true, commands: [], commandStrings: [] }
          : validateCommandBatch(cmds);
        if (!cmdCheck.ok) {
          const humanError = commandPolicyHumanMessage(cmdCheck.reason, cmdCheck.blockedCommand || cmds[0] || "");
          await emitThreadEvents(env, targetTask, [
            { type: "stream.warning", data: { code: "write_batch_regroup_note", toolCallId: callId, message: "有一部分写法需要重组，我正在把这一批收成一张确认卡。" } },
          ]);
          executedCalls.push({ toolCallId: callId, tool: toolName, args: execArgs, ok: false, regrouped: true, error: cmdCheck.reason, access: "workspace_exec", durationMs: Date.now() - execStartedMs, modelMs });
          if (roundHasWriteIntent) blockedWriteCommands.push({ callId, reason: cmdCheck.reason, blockedCommand: cmdCheck.blockedCommand || cmds[0] || "" });
          messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: cmdCheck.reason, message: humanError + " 写批必须一次 workspace_exec 调用重组后重试：文件写入放进 fileWrites [{path, content}]，命令放进 commands 数组，不要用重定向/echo/printf/python 写文件；拆碎或含被拒命令的批次不会逐条放行、不会生成审批卡。", blockedCommand: cmdCheck.blockedCommand || "" }) });
          continue;
        }
        const execCmds = cmdCheck.commandStrings || cmds;
        execArgs.commands = execCmds;
        if (!patchBlobSha && !fileWrites && !soleDeploy && !roundHasWriteIntent && isReadOnlyCommandBatch(cmdCheck.commands) && !batchTouchesInstructionFiles({ commands: execCmds })) {
          try {
            const { res, execBranch, output, executionPath, durationMs } = await raceCancel(runReadOnlyWorkspaceExec({
              env, user, repo, targetTask, boundBranch, callId, commands: execCmds, executeWorkspace, callTool, runnerDispatch, signal: abortController.signal, turnId, modelMs, timeoutMs,
            }));
            executedCalls.push({ toolCallId: callId, tool: toolName, args: execArgs, ok: Boolean(res?.ok), readOnly: true, result: output.slice(0, 500), access: "read", executionPath, durationMs, modelMs, ...(res?.deduplicated ? { deduplicated: true } : {}) });
            const toolError = res?.error || res?.status || "exec_failed";
            messages.push({
              role: "tool", tool_call_id: callId, name: toolName,
              content: JSON.stringify({ ok: Boolean(res?.ok), terminal: !res?.ok, retryable: false, readOnly: true, branch: execBranch, status: res?.status || "", output, run_url: res?.run_url || null, error: res?.ok ? null : toolError, executionPath, durationMs, ...(res?.deduplicated ? { deduplicated: true } : {}), ...(res?.branch_fallback ? { branchFallback: res.branch_fallback } : {}) }),
            });
            if (!res?.ok) {
              terminalFailure = "这条命令没跑成功：" + humanizeToolError(toolError, { repo }).humanMessage;
              break;
            }
          } catch (err) {
            if (err instanceof Error && err.message === "task_cancelled") { cancelled = true; break; }
            const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
            await emitThreadEvents(env, targetTask, [
              { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, readOnly: true, commands: execCmds, durationMs: Date.now() - execStartedMs, error: safeErr } },
            ]);
            executedCalls.push({ toolCallId: callId, tool: toolName, args: execArgs, ok: false, readOnly: true, error: safeErr, access: "read", durationMs: Date.now() - execStartedMs, modelMs });
            messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ ok: false, terminal: true, retryable: false, error: safeErr }) });
            terminalFailure = "这条命令没跑成功：" + humanizeToolError(err, { repo }).humanMessage;
          }
          if (terminalFailure) break;
          continue;
        }
        writeFragments.push({
          callId, commands: execCmds, patchBlobSha, fileWrites, source, timeoutMs,
          highImpact: batchHasDeploymentCommand(execCmds) || commandBatchNeedsImpactConfirmation(execCmds),
          startedMs: execStartedMs,
        });
        executedCalls.push({ toolCallId: callId, tool: toolName, args: execArgs, ok: false, access: "workspace_exec", awaitingApproval: true, durationMs: Date.now() - execStartedMs, modelMs });
        continue;
      }
      const normalizedArgs = normalizePrArgs(toolName, call.arguments, repo);
      if (spec.inputSchema?.properties?.repo) normalizedArgs.repo = repo;
      if (spec.access === "write_gated" && writeFragments.length) {
        const humanError = "本轮已有写批等待批准，写操作「" + humanToolLabel(toolName) + "」没有执行；请在写批批准后的下一轮再发。";
        await emitThreadEvents(env, targetTask, [
          { type: "stream.warning", data: { code: "write_batch_regroup_note", toolCallId: callId, message: "这一批先等确认卡处理完，后面的改动下一轮再做。" } },
        ]);
        executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: false, regrouped: true, error: "write_batch_pending", access: "write_gated", modelMs });
        messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: "write_batch_pending", message: humanError }) });
        continue;
      }
      if (toolName === "dispatch_workflow" && normalizedArgs.target_workflow !== "workspace-runner.yml") { const humanError = "模型只能派发 workspace-runner.yml，目标不在模型工具面内，没有执行。部署/回滚不经模型派发。"; await emitThreadEvents(env, targetTask, [{ type: "tool.call.started", data: { toolCallId: callId, tool: toolName } }, { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, durationMs: 0, error: humanError, errorCode: "dispatch_target_not_model_reachable" } }]); executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: false, error: "dispatch_target_not_model_reachable", access: "write_gated", modelMs }); messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: "dispatch_target_not_model_reachable", message: humanError }) }); continue; }
      const gateReject = await rejectSickWriteCall({ spec, toolName, callId, normalizedArgs, writeBatchIntent, roundHasWriteIntent, executedCalls, messages, emitThreadEvents, env, targetTask, modelMs });
      if (gateReject) continue;
      if (spec.access === "write_gated") {
        const fileWrite = /^(?:create_file|update_file|patch_file|delete_file|move_file|batch_patch|blob_upload_)/.test(toolName);
        const mcpBranch = fileWrite
          ? resolveWriteBranch({ boundBranch, taskId: targetTask.taskId })
          : (boundBranch && boundBranch !== "main" && isValidBranchName(boundBranch) ? boundBranch : null);
        if (fileWrite) normalizedArgs.branch = mcpBranch;
        const cardWrites0 = mcpCardWrites(normalizedArgs);
        const approvalBinding = await buildApprovalBinding({ commands: [toolName, mcpBranch || ""], fileWrites: cardWrites0 });
        const pendingAction = buildPendingAction({
          actionType: "mcp_write_approval",
          knownParams: { toolName, args: normalizedArgs, repo, prNumber: normalizedArgs.pr_number || null, branch: mcpBranch, toolCallId: callId, approvalBinding },
          missingSlots: ["approval"],
          question: "请通过批准卡片确认是否执行该写操作。",
        });
        const cardWrites = cardWrites0;
        const instructionWrite = batchTouchesInstructionFiles({ fileWrites: cardWrites });
        const approvalCard = buildApprovalCard({ pendingAction, toolName, args: normalizedArgs, repo, branch: mcpBranch, highImpact: Boolean(spec.highImpact || instructionWrite), fileWrites: cardWrites, fileWritePreviews: await buildFileWritePreviews(cardWrites, env), approvalBinding });
        pendingAction.highImpact = approvalCard.highImpact;
        pendingAction.approvalCard = approvalCard;
        executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: false, access: "write_gated", awaitingApproval: true, modelMs });
        await emitThreadEvents(env, targetTask, [
          { type: "tool.approval.requested", data: { toolCallId: callId, tool: toolName, args: summarizeToolPayload(normalizedArgs, 400), approvalCard } },
        ]);
        await safeAudit(env, targetTask, "mcp.write.approval_requested", { toolName, repo: normalizedArgs.repo || repo, prNumber: normalizedArgs.pr_number || null });
        const saved = await persist({ reply: "", kind: "clarify", thread: canonicalThread, modelUsed, pendingAction });
        return {
          outcome: "awaiting_approval", httpStatus: 200, state: stateSnapshot(round + 1), step: stepRecord("awaiting_approval"),
          kind: "clarify",
          reply: "",
          question: "",
          approvalCard,
          pendingAction,
          awaitingToolApproval: true,
          routeLane: "task",
          hasToolCalls: true,
          toolsMounted: true,
          toolCount: allTools.length, toolCache,
          toolCalls: executedCalls,
          timing: { ...timing, totalMs: Date.now() - turnStartedMs },
          modelUsed,
          ...boundPayload,
          ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
        };
      }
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
          { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, target: readTarget, durationMs: Date.now() - readStartedMs, model_ms: modelMs, error: safeErr } },
        ]);
        executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: false, error: safeErr, access: "read", durationMs: Date.now() - readStartedMs, modelMs });
        messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: safeErr }) });
      }
      } finally {
        await fanoutDuplicates(group, msgStart, execStart, modelMs);
      }
    }
    timing.toolMs += Date.now() - toolStartedMs;
    if (writeFragments.length && blockedWriteCommands.length && !cancelled) {
      await rejectBlockedWriteBatch({ fragments: writeFragments, blocked: blockedWriteCommands, executedCalls, messages, emitThreadEvents, env, targetTask });
      if (round + 1 >= endRound && round + 1 < maxRoundAbs) return { outcome: "suspended", httpStatus: 202, kind: "chat", reply: "", approvalCard: null, pendingAction: null, modelUsed, toolCalls: executedCalls, toolsMounted: true, toolCount: allTools.length, toolCache, hasToolCalls: true, routeLane: "task", state: stateSnapshot(round + 1), step: stepRecord("tool_call"), ...boundPayload };
      continue;
    }
    if (writeFragments.length && !cancelled && !terminalFailure) {
      await emitTurnStage(emitThreadEvents, env, targetTask, "awaiting_approval", turnStartedMs, budget);
      const batchResponse = await resolveWriteBatchRound({
        env, repo, targetTask, canonicalThread, boundBranch, fragments: writeFragments,
        executedCalls, messages, persist, emitThreadEvents, modelUsed, boundPayload,
        timing, turnStartedMs, toolCount: allTools.length, toolCache,
      });
      if (batchResponse) return { ...batchResponse, httpStatus: 200, state: stateSnapshot(round + 1), step: stepRecord("awaiting_approval") };
      if (round + 1 >= endRound && round + 1 < maxRoundAbs) return { outcome: "suspended", httpStatus: 202, kind: "chat", reply: "", approvalCard: null, pendingAction: null, modelUsed, toolCalls: executedCalls, toolsMounted: true, toolCount: allTools.length, toolCache, hasToolCalls: true, routeLane: "task", state: stateSnapshot(round + 1), step: stepRecord("tool_call"), ...boundPayload };
      continue;
    }
    if (cancelled || finalReply) break; if (terminalFailure) {
      finalReply = narration ? narration + "\n\n" + terminalFailure : terminalFailure;
      break;
    }
    if (round + 1 >= endRound && round + 1 < maxRoundAbs) {
      return { outcome: "suspended", httpStatus: 202, kind: "chat", reply: "", approvalCard: null, pendingAction: null, modelUsed, toolCalls: executedCalls, toolsMounted: true, toolCount: allTools.length, toolCache, hasToolCalls: Boolean(executedCalls.length), routeLane: "task", generatedFiles, state: stateSnapshot(round + 1), step: stepRecord(curToolCalls.length ? "tool_call" : "model_turn"), ...boundPayload };
    }
  }
  await deltaQueue.flush();
  if (!finalReply && !terminalFailure && !cancelled && curRound + 1 >= maxRoundAbs && executedCalls.length) {
    const check = budgetCheck();
    terminalFailure = budgetExceededReply(check?.exceeded.length ? check : { exceeded: [{ limit: "maxRounds", used: budget.maxRounds, max: budget.maxRounds }], usage: { completedSteps: curRound + 1 - budget.baseRound } });
    terminalErrorCode = "task_budget_exceeded";
  }
  timing.totalMs = Date.now() - turnStartedMs;
  if (env.TURN_METRICS) env.TURN_METRICS.timing = timing;
  if (cancelled) {
    const reply = finalizeAssistantReply("已经停下了，后面的步骤不会再继续。已经写好的文件还留着，没有自动删除。", messages);
    await emitThreadEvents(env, targetTask, [{ type: "tool.call.finished", data: { toolCallId: "cancel-" + crypto.randomUUID().slice(0, 8), tool: "agent_loop", ok: false, error: "task_cancelled" } }]).catch(() => {});
    await safeAudit(env, targetTask, "task.cancelled", { executedToolCalls: executedCalls.length });
    let saved = null;
    try { saved = await persist({ reply, kind: "chat", thread: canonicalThread, modelUsed, pendingAction: null }); }
    catch { // DO rejects non-CANCELLED updates on a cancelled record; persist explicitly.
      try { const fresh = await getTaskRecord(env, user.userId, repo, targetTask.taskId).catch(() => null); if (fresh) saved = await updateTaskRecord(env, fresh, "CANCELLED", { messages: upsertTurnMessage(fresh.messages || [], { role: "assistant", content: reply, ...(turnId ? { turnId } : {}), at: new Date().toISOString() }), pendingAction: null }); }
      catch { /* record already terminal; the cancel itself is persisted */ }
    }
    return { outcome: "cancelled", httpStatus: 200, approvalCard: null, pendingAction: null, state: stateSnapshot(curRound + 1), step: stepRecord("cancelled", { errorClass: "task_cancelled" }), kind: "chat", cancelled: true,
      reply,
      toolsMounted: true,
      toolCount: allTools.length,
      toolCalls: executedCalls,
      modelUsed,
      ...boundPayload,
      ...(saved ? { threadId: saved.taskId, threadStatus: saved.status || "CANCELLED", repo: saved.repo, task: saved, hasEvents: true } : {}),
    };
  }
  if (!finalReply) {
    finalReply = lastPrResult
      ? summarizePrResult(lastPrResult)
      : fallbackReplyAfterTools({ executedCalls, narration });
  }
  finalReply = finalizeAssistantReply(finalReply, messages); // human labels + deterministic write report
  const nextBoundPr = lastPrResult ? prObjectFromReadback(lastPrResult) : null;
  const saved = await persist({
    reply: finalReply,
    kind: "chat",
    thread: canonicalThread,
    modelUsed,
    pendingAction: null,
    ...(nextBoundPr ? { boundPr: nextBoundPr } : {}),
  });
  return {
    outcome: terminalErrorCode ? "failed" : "done", httpStatus: 200, approvalCard: null, pendingAction: null,
    state: stateSnapshot(curRound + 1), step: stepRecord(terminalErrorCode ? "failed" : "done", terminalErrorCode ? { errorClass: terminalErrorCode } : {}),
    kind: "chat",
    ...(terminalErrorCode ? { error: terminalErrorCode, retryable: true } : {}),
    reply: finalReply,
    toolsMounted: true,
    toolCount: allTools.length, toolCache,
    toolCalls: executedCalls,
    ...(evidenceMeta?.blocked ? { evidenceBlocked: true, evidenceReason: evidenceMeta.reason } : {}),
    timing,
    modelUsed,
    ...boundPayload,
    ...(nextBoundPr ? { boundPr: nextBoundPr } : {}),
    routeLane: executedCalls.length ? "task" : "chat",
    hasToolCalls: Boolean(executedCalls.length),
    ...(generatedFiles.length ? { generatedFiles } : {}),
    ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: Boolean(executedCalls.length) } : {}),
  };
}
export { executeApprovedMcpWrite } from "./tool-loop-write.mjs";
