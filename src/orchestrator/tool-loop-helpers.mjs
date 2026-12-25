import { createExecutionEnvelope } from "../contracts/v1/execution-context.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { appendTaskEvents } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { summarizeToolPayload } from "../tools/mcp-catalog.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { actor } from "./principal.mjs";

export const READBACK_TOOL_MAP = Object.freeze({
  close_pr: "get_pr",
  merge_pr: "get_pr",
  delete_branch: "get_branch",
  delete_file: "get_file",
  update_ref: "get_ref",
  cancel_run: "get_run",
});

export async function emitThreadEvents(env, task, events) {
  return appendTaskEvents(env, task, events);
}

export async function safeAudit(env, task, type, payload) {
  try {
    await auditFor(env, task).write(buildEventEnvelope(task, type, payload));
  } catch {
    // Callers with fail-closed semantics handle audit explicitly.
  }
}

export function summarizePrResult(pr, fallbackNumber = null) {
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

export function prObjectFromReadback(data, fallbackNumber = null) {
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

export async function runReadOnlyWorkspaceExec({
  env,
  user,
  repo,
  targetTask,
  boundBranch,
  callId,
  commands,
  executeWorkspace = executeWorkspaceTool,
  runnerDispatch = null,
}) {
  const execBranch = boundBranch || "main";
  const basePrincipal = actor(user);
  const execPrincipal = {
    ...basePrincipal,
    capabilitySet: [...new Set([...(Array.isArray(basePrincipal.capabilitySet) ? basePrincipal.capabilitySet : []), "workspace:exec"])],
  };
  const resourceScope = { tenantId: user.userId, projectId: repo, resourceId: targetTask.taskId, repo, ref: execBranch, taskId: targetTask.taskId };
  const executionContext = createExecutionEnvelope({
    principal: execPrincipal,
    repo,
    ref: execBranch,
    taskId: targetTask.taskId,
    operation: "workspace.exec",
    authorization: { capabilitySet: execPrincipal.capabilitySet, resourceScope },
    control: { deadline: new Date(Date.now() + 300000).toISOString(), budget: {}, idempotencyKey: "ro-" + crypto.randomUUID() },
    evidence: { traceId: crypto.randomUUID(), eventId: crypto.randomUUID(), evidenceRefs: [] },
  });
  const commandText = commands.join(" && ");
  await emitThreadEvents(env, targetTask, [
    { type: "tool.call.started", data: { toolCallId: callId, tool: "workspace_exec", args: summarizeToolPayload({ commands, readOnly: true, branch: execBranch }, 400) } },
    { type: "command.started", data: { toolCallId: callId, index: 0, command: commandText } },
  ]);
  const res = await executeWorkspace({
    env,
    principal: execPrincipal,
    task: { ...targetTask, repo, branch: execBranch, ref: execBranch, executionContext },
    toolName: "workspace_exec",
    args: { commands },
    agentProvider: "agent",
    toolCallId: callId,
    runnerDispatch,
  });
  const outputLines = Array.isArray(res?.logs)
    ? res.logs.flatMap((line) => redactAllSecrets(String(line), env).split(/\r?\n/)).filter((l) => l.length > 0).slice(-200)
    : [];
  await emitThreadEvents(env, targetTask, [
    ...(outputLines.length ? [{ type: "output", data: { toolCallId: callId, index: 0, stream: "stdout", lines: outputLines } }] : []),
    { type: "command.finished", data: { toolCallId: callId, index: 0, command: commandText, exitCode: res?.ok ? 0 : 1 } },
    {
      type: "tool.call.finished",
      data: {
        toolCallId: callId,
        tool: "workspace_exec",
        ok: Boolean(res?.ok),
        readOnly: true,
        result: res?.ok ? (outputLines.join("\n").slice(0, 500) || "完成") : undefined,
        error: res?.ok ? undefined : String(res?.error || res?.status || "exec_failed").slice(0, 240),
      },
    },
  ]);
  return { res, execBranch, output: outputLines.join("\n") };
}
