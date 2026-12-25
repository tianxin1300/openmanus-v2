import { callGithubMcpTool } from "../tools/github.mjs";
import {
  assertWriteCompletionEvidence,
  buildTerminalToolSpec,
  classifyMcpTool,
  formatMcpWriteApprovalQuestion,
  looksLikeWriteClaim,
  mountMcpTools,
  normalizePrArgs,
  parseMcpToolObject,
  requiredCapabilityForTool,
  summarizeToolPayload,
  verifyMcpWriteReadback,
} from "../tools/mcp-catalog.mjs";
import { appendTaskEvents, updateTaskRecord, getTaskRecord } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { actor, authorize } from "./principal.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { buildPendingAction } from "./pending-action.mjs";
import { buildCommandConfirmationQuestion } from "./command-confirmation.mjs";
import { json } from "../shared/http.mjs";

const MAX_TOOL_ROUNDS = 6;
const READBACK_TOOL_MAP = Object.freeze({
  close_pr: "get_pr",
  merge_pr: "get_pr",
  delete_branch: "get_branch",
  delete_file: "get_file",
  update_ref: "get_ref",
  cancel_run: "get_run",
});

// Tools are mounted by default on every chat turn; the model decides whether to invoke them.
export function shouldMountChatTools() {
  return true;
}

export async function emitThreadEvents(env, task, events) {
  return appendTaskEvents(env, task, events);
}

async function safeAudit(env, task, type, payload) {
  try {
    await auditFor(env, task).write(buildEventEnvelope(task, type, payload));
  } catch {
    // Callers with fail-closed semantics handle audit explicitly.
  }
}

function summarizePrResult(pr, fallbackNumber = null) {
  if (!pr || typeof pr !== "object") return "";
  const num = pr.number || fallbackNumber || "?";
  const merged = Boolean(pr.merged || pr.merged_at);
  const state = merged ? "merged" : String(pr.state || "unknown").toLowerCase();
  const label = state === "merged" ? "已合并" : state === "closed" ? "已关闭" : state === "open" ? "开启中" : state;
  const parts = ["PR #" + num + " 状态：" + label];
  if (pr.title) parts.push("标题：" + pr.title);
  if (pr.head?.ref) parts.push("分支：" + pr.head.ref + (pr.base?.ref ? " → " + pr.base.ref : ""));
  if (pr.html_url || pr.url) parts.push("链接：" + (pr.html_url || pr.url));
  return parts.join("\n");
}

function prObjectFromReadback(data, fallbackNumber = null) {
  if (!data || typeof data !== "object") return null;
  const number = Number(data.number || fallbackNumber || 0) || null;
  if (!number) return null;
  const merged = Boolean(data.merged || data.merged_at);
  const state = merged ? "merged" : String(data.state || "").toLowerCase() === "closed" ? "closed" : "open";
  return {
    number,
    url: data.html_url || data.url || null,
    state,
    merged,
    mergeSha: merged ? (data.merge_commit_sha || data.mergeSha || null) : null,
    title: data.title || null,
  };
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
}) {
  const targetTask = canonicalThread || chatTask;
  const mounted = await mountMcpTools(env, listSpecs ? { listSpecs } : undefined);
  if (!mounted.ok) {
    await emitThreadEvents(env, targetTask, [
      { type: "tool.mount.failed", data: { error: mounted.error, message: mounted.message } },
    ]);
    await safeAudit(env, targetTask, "mcp.tools.mount_failed", { error: mounted.error });
    const saved = await persist({ reply: mounted.message, kind: "chat", thread: canonicalThread, modelUsed: null, pendingAction: null });
    return json({
      kind: "chat",
      reply: mounted.message,
      toolsMounted: false,
      toolMountFailed: true,
      toolMountError: mounted.error,
      modelUsed: null,
      ...boundPayload,
      ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
    }, 503);
  }

  const allTools = [...mounted.tools, buildTerminalToolSpec()];
  const toolMap = new Map(mounted.toolMap);
  toolMap.set("workspace_exec", allTools[allTools.length - 1]);

  await emitThreadEvents(env, targetTask, [
    { type: "tool.mounted", data: { count: allTools.length, tools: allTools.slice(0, 40).map((t) => t.name) } },
  ]);
  await safeAudit(env, targetTask, "mcp.tools.mounted", { count: allTools.length });

  const sysPrompt = [
    "你是 OpenManus 对话工作间助手，已挂载 my-github-mcp 工具与 workspace_exec 终端工具。",
    "当前仓库：" + (repo || "未选择") + (boundBranch ? "；当前绑定分支：" + boundBranch : "") + "。",
    "规则：",
    "1. 查询 PR、分支、文件、CI 状态时必须调用真实工具，不得编造或凭记忆回答。",
    "2. 跑命令查看分支/状态时调用 workspace_exec，传入 commands 数组；服务端会先确认再交由 workspace-runner 执行。",
    "3. 关闭 PR、合并 PR、删除分支/文件等写操作直接调用对应工具（如 close_pr），服务端会拦截并弹批准，批准后再执行并回读验证。",
    "4. 没有看到真实工具返回证据前，严禁声称操作已完成。",
    continuityBlock ? "\n上下文：\n" + continuityBlock : "",
  ].filter(Boolean).join("\n");

  const messages = [
    { role: "system", content: sysPrompt },
    ...historyMsgs,
    { role: "user", content: message },
  ];

  const executedCalls = [];
  let finalReply = "";
  let modelUsed = null;
  let lastPrResult = null;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    let detail;
    if (typeof provider?.completeDetailed === "function") {
      detail = await provider.completeDetailed(messages, { tools: allTools, timeoutMs: 30000, jsonMode: false });
    } else {
      const text = await provider.complete(messages, { tools: allTools, timeoutMs: 30000, jsonMode: false });
      detail = { text, tool_calls: [] };
    }
    modelUsed = provider?.lastUsed || modelUsed || (detail?.provider ? { provider: detail.provider, model: detail.model } : null);
    const toolCalls = Array.isArray(detail?.tool_calls) ? detail.tool_calls : [];

    if (!toolCalls.length) {
      finalReply = String(detail?.text || "").trim();
      if (looksLikeWriteClaim(finalReply) && !executedCalls.some((c) => c.ok && c.access === "write_gated")) {
        finalReply = "服务端拦截：本次对话没有真实写操作执行与回读验证证据，不能报告操作已完成。";
        await emitThreadEvents(env, targetTask, [
          { type: "stream.warning", data: { code: "write_claim_blocked", message: finalReply } },
        ]);
      }
      break;
    }

    messages.push({ role: "assistant", content: detail?.text || "", tool_calls: toolCalls });

    for (const call of toolCalls) {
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
        const cmds = Array.isArray(call.arguments?.commands) ? call.arguments.commands.map(String).filter(Boolean) : [];
        const command = redactAllSecrets(cmds[0] || "", env);
        const question = buildCommandConfirmationQuestion(command, repo, boundBranch);
        const pendingAction = buildPendingAction({
          actionType: "command_confirmation",
          knownParams: { repo, branch: boundBranch, command, commands: cmds },
          missingSlots: ["action"],
          question,
        });
        await emitThreadEvents(env, targetTask, [
          { type: "tool.approval.requested", data: { toolCallId: callId, tool: toolName, command } },
        ]);
        const saved = await persist({ reply: question, kind: "clarify", thread: canonicalThread, modelUsed, pendingAction });
        return json({
          kind: "clarify",
          reply: question,
          question,
          pendingAction,
          toolsMounted: true,
          toolCount: allTools.length,
          toolCalls: executedCalls,
          modelUsed,
          ...boundPayload,
          ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
        });
      }

      const normalizedArgs = normalizePrArgs(toolName, call.arguments, repo);
      if (spec.access === "write_gated") {
        const question = formatMcpWriteApprovalQuestion({ toolName, args: normalizedArgs, repo });
        const pendingAction = buildPendingAction({
          actionType: "mcp_write_approval",
          knownParams: { toolName, args: normalizedArgs, repo: normalizedArgs.repo || repo, prNumber: normalizedArgs.pr_number || null, branch: boundBranch },
          missingSlots: ["approval"],
          question,
        });
        await emitThreadEvents(env, targetTask, [
          { type: "tool.approval.requested", data: { toolCallId: callId, tool: toolName, args: summarizeToolPayload(normalizedArgs, 400) } },
        ]);
        await safeAudit(env, targetTask, "mcp.write.approval_requested", { toolName, repo: normalizedArgs.repo || repo, prNumber: normalizedArgs.pr_number || null });
        const saved = await persist({ reply: question, kind: "clarify", thread: canonicalThread, modelUsed, pendingAction });
        return json({
          kind: "clarify",
          reply: question,
          question,
          pendingAction,
          awaitingToolApproval: true,
          toolsMounted: true,
          toolCount: allTools.length,
          toolCalls: executedCalls,
          modelUsed,
          ...boundPayload,
          ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
        });
      }

      // Read-only tool execution with full event stream trail.
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.started", data: { toolCallId: callId, tool: toolName, args: summarizeToolPayload(normalizedArgs, 400) } },
      ]);
      try {
        const cap = requiredCapabilityForTool(toolName);
        const resScope = { tenantId: user.userId, projectId: normalizedArgs.repo || repo, resourceId: targetTask.taskId };
        if (!authorize(user, cap, resScope).allowed) throw new Error("policy_denied:" + cap);
        const raw = await callTool(env, toolName, normalizedArgs, { user });
        const parsed = parseMcpToolObject(raw);
        if (toolName === "get_pr") lastPrResult = parsed;
        const preview = summarizeToolPayload(parsed, 500);
        await emitThreadEvents(env, targetTask, [
          { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: true, result: preview } },
        ]);
        executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: true, result: preview, access: "read" });
        messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify(parsed) });
      } catch (err) {
        const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
        await emitThreadEvents(env, targetTask, [
          { type: "tool.call.finished", data: { toolCallId: callId, tool: toolName, ok: false, error: safeErr } },
        ]);
        executedCalls.push({ toolCallId: callId, tool: toolName, args: normalizedArgs, ok: false, error: safeErr, access: "read" });
        messages.push({ role: "tool", tool_call_id: callId, name: toolName, content: JSON.stringify({ error: safeErr }) });
      }
    }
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
    toolCount: allTools.length,
    toolCalls: executedCalls,
    modelUsed,
    ...boundPayload,
    ...(nextBoundPr ? { boundPr: nextBoundPr } : {}),
    ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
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
  await emitThreadEvents(env, targetTask, [
    { type: "tool.approval.approved", data: { toolCallId: execCallId, tool: toolName, args: summarizeToolPayload(args, 400) } },
    { type: "tool.call.started", data: { toolCallId: execCallId, tool: toolName, args: summarizeToolPayload(args, 400) } },
  ]);

  let execResult;
  try {
    execResult = await callTool(env, toolName, args, { user });
    const parsedExec = parseMcpToolObject(execResult);
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: true, result: summarizeToolPayload(parsedExec, 500) } },
    ]);
  } catch (err) {
    const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: execCallId, tool: toolName, ok: false, error: safeErr } },
    ]);
    const failReply = "写操作「" + toolName + "」执行失败，未完成：" + safeErr;
    const saved = await persist({ reply: failReply, kind: "chat", thread: targetTask, modelUsed: null, pendingAction: null });
    return json({
      kind: "chat", reply: failReply, verified: false, pendingAction: null, pendingActionCleared: true,
      ...boundPayload, ...(saved ? { threadId: saved.taskId, threadStatus: "CHAT", repo: saved.repo, task: saved, hasEvents: true } : {}),
    }, 502);
  }

  // Mandatory post-write readback verification.
  const verifyCallId = "verify-" + crypto.randomUUID().slice(0, 8);
  let verification;
  try {
    const expectedVerifyTool = READBACK_TOOL_MAP[toolName] || null;
    if (expectedVerifyTool) {
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.started", data: { toolCallId: verifyCallId, tool: expectedVerifyTool, args: summarizeToolPayload(args, 400) } },
      ]);
    }
    verification = await verifyMcpWriteReadback({ env, toolName, args, scope: { user }, callTool });
    if (verification.verifyTool) {
      await emitThreadEvents(env, targetTask, [
        { type: "tool.call.finished", data: { toolCallId: verifyCallId, tool: verification.verifyTool, ok: verification.verified, result: summarizeToolPayload(verification.data, 500) } },
      ]);
    }
  } catch (err) {
    const safeErr = redactAllSecrets(err instanceof Error ? err.message : String(err), env).slice(0, 240);
    verification = { verified: false, verifyTool: "readback", data: null, summary: "回读验证异常：" + safeErr };
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.finished", data: { toolCallId: verifyCallId, tool: "readback", ok: false, error: safeErr } },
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
