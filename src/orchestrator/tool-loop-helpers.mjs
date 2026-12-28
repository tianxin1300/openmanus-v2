import { createExecutionEnvelope } from "../contracts/v1/execution-context.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { appendTaskEvents } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { summarizeToolPayload } from "../tools/mcp-catalog.mjs";
import { executeWorkspaceTool } from "../workspace/executor.mjs";
import { actor, authorize } from "./principal.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { githubAppAccess } from "./github-app.mjs";
import { planDirectReadBatch, executeDirectReadBatch } from "../workspace/direct-read.mjs";
import { deriveExecKeys } from "../workspace/exec-idempotency.mjs";
import { resolveLiveBoundBranch } from "./branch-fallback.mjs";

export const READBACK_TOOL_MAP = Object.freeze({
  create_branch: "get_branch",
  batch_patch: "get_branch",
  create_file: "get_file",
  update_file: "get_file",
  patch_file: "get_file",
  move_file: "get_file",
  close_pr: "get_pr",
  merge_pr: "get_pr",
  delete_branch: "get_branch",
  delete_file: "get_file",
  update_ref: "get_ref",
  cancel_run: "get_run",
});

export function extractTargetMeta(args = {}, fallbackRepo = "") {
  const src = args && typeof args === "object" ? args : {};
  const repo = String(src.repo || fallbackRepo || "").trim().toLowerCase() || null;
  const prRaw = src.pr_number ?? src.prNumber ?? src.pull_number ?? src.number;
  const prNum = Number(prRaw);
  const pr_number = Number.isInteger(prNum) && prNum > 0 ? prNum : null;
  const branch = typeof src.branch === "string" && src.branch.trim() ? src.branch.trim() : null;
  const path = typeof src.path === "string" && src.path.trim() ? src.path.trim().replace(/^\/+/, "") : null;
  const ref = typeof src.ref === "string" && src.ref.trim() ? src.ref.trim() : null;
  const runRaw = src.run_id ?? src.runId;
  const runNum = Number(runRaw);
  const run_id = Number.isInteger(runNum) && runNum > 0 ? runNum : null;
  return { repo, pr_number, branch, path, ref, run_id };
}

export function targetsMatch(writeTool, writeTarget = {}, readTarget = {}) {
  const w = writeTarget || {};
  const r = readTarget || {};
  if (w.repo && (!r.repo || w.repo !== r.repo)) return false;
  if (writeTool === "close_pr" || writeTool === "merge_pr") {
    return w.pr_number !== null && w.pr_number !== undefined && w.pr_number === r.pr_number;
  }
  if (writeTool === "delete_branch") {
    return Boolean(w.branch) && w.branch === r.branch;
  }
  if (writeTool === "delete_file") {
    if (!w.path || w.path !== r.path) return false;
    if (w.ref && w.ref !== r.ref) return false;
    if (w.branch && w.branch !== r.branch) return false;
    return true;
  }
  if (writeTool === "update_ref") {
    return Boolean(w.ref) && w.ref === r.ref;
  }
  if (writeTool === "cancel_run") {
    return w.run_id !== null && w.run_id !== undefined && w.run_id === r.run_id;
  }
  return false;
}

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

function normalizeSinglePrOutcome(data, fallbackNumber = null) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const merged = Boolean(data.merged || data.merged_at);
  const rawState = String(data.pr_state ?? data.state ?? "").trim().toLowerCase();
  const pr_state = merged
    ? "merged"
    : rawState === "merged"
      ? "merged"
      : rawState === "closed"
        ? "closed"
        : rawState === "open"
          ? "open"
          : (rawState || null);
  const rawNum = Number(data.pr_number ?? data.number ?? fallbackNumber ?? 0);
  const pr_number = Number.isInteger(rawNum) && rawNum > 0 ? rawNum : null;
  if (!pr_state && !pr_number) return null;
  return {
    ...(pr_number ? { pr_number } : {}),
    ...(pr_state ? { pr_state } : {}),
    merged: merged || pr_state === "merged",
  };
}

export function extractReadOutcome(toolName, data, fallbackNumber = null) {
  if (!data || typeof data !== "object") return null;
  if (toolName === "get_pr") return normalizeSinglePrOutcome(data, fallbackNumber);
  if (toolName === "list_prs" || toolName === "list_pull_requests") {
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(data.prs)
        ? data.prs
        : Array.isArray(data.pulls)
          ? data.pulls
          : Array.isArray(data.items)
            ? data.items
            : Array.isArray(data.results)
              ? data.results
              : null;
    if (!rawList) return null;
    const prs = rawList.slice(0, 20).map((item) => normalizeSinglePrOutcome(item)).filter((item) => item?.pr_number && item?.pr_state);
    return { prs };
  }
  return null;
}

// Read-only workspace_exec: direct-API rewrite when the whole batch maps,
// otherwise the Runner. No self-granted workspace:exec: direct runs under
// github:read + repository authorization, and the executor derives the same
// github:read capability for read-only Runner batches.
export async function runReadOnlyWorkspaceExec({
  env,
  user,
  repo,
  targetTask,
  boundBranch,
  callId,
  commands,
  executeWorkspace = executeWorkspaceTool,
  callTool = callGithubMcpTool,
  checkRepoAccess = githubAppAccess,
  runnerDispatch = null,
  getBranchImpl = null,
  prMerged = false,
  signal = null,
  turnId = null,
  modelMs = null,
  timeoutMs = null,
}) {
  const startedMs = Date.now();
  const resolved = await resolveLiveBoundBranch({
    env, repo, boundBranch, prMerged,
    scope: { task: targetTask },
    ...(getBranchImpl ? { getBranchImpl } : {}),
  });
  const execBranch = resolved.branch;
  const fallbackNotice = resolved.fellBack ? resolved.notice : null;
  const branchFallback = fallbackNotice ? { from: boundBranch, to: execBranch, reason: resolved.reason, notice: fallbackNotice } : null;
  const commandText = commands.join(" && ");
  const plan = planDirectReadBatch(commands, { repo, branch: execBranch });
  if (plan.blocked) {
    const error = "direct_read_blocked:" + plan.reason;
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.started", data: { toolCallId: callId, tool: "workspace_exec", readOnly: true, read_only: true, execution_path: "direct_api", commands } },
      { type: "tool.call.finished", data: { toolCallId: callId, tool: "workspace_exec", ok: false, readOnly: true, read_only: true, execution_path: "direct_api", commands, durationMs: Date.now() - startedMs, error } },
    ]);
    await safeAudit(env, targetTask, "workspace.exec.blocked", { tool_call_id: callId, tool_name: "workspace_exec", branch: execBranch, reason: error, read_only: true, execution_path: "direct_api", changed_paths: [] });
    return { res: { ok: false, status: "blocked", error, logs: [error] }, execBranch, output: error, branchFallback, executionPath: "direct_api", durationMs: Date.now() - startedMs };
  }
  if (plan.ok) {
    const resourceScope = { tenantId: user.userId, projectId: repo, resourceId: targetTask.taskId };
    if (!authorize(user, "github:read", resourceScope).allowed) throw new Error("policy_denied:github:read");
    const access = await checkRepoAccess(env, user, repo);
    if (!access?.ok) throw new Error(access?.reason || "repository_not_authorized");
    const dispatchMs = Date.now() - startedMs;
    await emitThreadEvents(env, targetTask, [
      { type: "tool.call.started", data: { toolCallId: callId, tool: "workspace_exec", readOnly: true, read_only: true, execution_path: "direct_api", commands, args: summarizeToolPayload({ commands, readOnly: true, branch: execBranch, directTools: plan.steps.map((s) => s.tool).filter(Boolean), ...(branchFallback ? { branchFallback: { from: boundBranch, to: execBranch, reason: resolved.reason } } : {}) }, 400) } },
      { type: "command.started", data: { toolCallId: callId, index: 0, command: commandText, execution_path: "direct_api", read_only: true } },
    ]);
    // Direct failure propagates to the caller; never silently re-run on Runner.
    const direct = await executeDirectReadBatch({ env, plan, repo, branch: execBranch, callTool, scope: { user, task: targetTask, repo, requestId: callId }, signal });
    const output = fallbackNotice ? [fallbackNotice, direct.output].filter(Boolean).join("\n") : direct.output;
    const durationMs = Date.now() - startedMs;
    const timing = { durationMs, dispatch_ms: dispatchMs, downstream_ms: direct.downstreamMs, return_ms: Math.max(0, durationMs - dispatchMs - direct.downstreamMs), ...(modelMs !== null ? { model_ms: modelMs } : {}) };
    await emitThreadEvents(env, targetTask, [
      ...(output ? [{ type: "output", data: { toolCallId: callId, index: 0, stream: "stdout", lines: output.split(/\r?\n/).slice(-200) } }] : []),
      { type: "command.finished", data: { toolCallId: callId, index: 0, command: commandText, exitCode: 0, execution_path: "direct_api", read_only: true, before_sha: direct.headSha, after_sha: direct.headSha, ...timing } },
      { type: "tool.call.finished", data: { toolCallId: callId, tool: "workspace_exec", ok: true, readOnly: true, read_only: true, execution_path: "direct_api", commands, before_sha: direct.headSha, after_sha: direct.headSha, ...(branchFallback ? { branchFallback: { from: boundBranch, to: execBranch, reason: resolved.reason } } : {}), result: output.slice(0, 500) || "完成", ...timing } },
    ]);
    await safeAudit(env, targetTask, "workspace.tool.executed", {
      actor_id: user.actorId || user.userId, agent_provider: "agent", tool_call_id: callId, tool_name: "workspace_exec",
      branch: execBranch, before_sha: direct.headSha, after_sha: direct.headSha, changed_paths: [], snapshot_id: null,
      exec_status: "completed", read_only: true, execution_path: "direct_api", direct_tools: direct.directTools,
      duration_ms: durationMs, dispatch_ms: dispatchMs, downstream_ms: direct.downstreamMs,
    });
    const res = { ok: true, status: "completed", logs: output ? output.split(/\r?\n/) : [], before_sha: direct.headSha, after_sha: direct.headSha, execution_path: "direct_api", direct_tools: direct.directTools, duration_ms: durationMs, dispatch_ms: dispatchMs, downstream_ms: direct.downstreamMs };
    return { res, execBranch, output, branchFallback, executionPath: "direct_api", durationMs, dispatchMs, downstreamMs: direct.downstreamMs };
  }
  const execPrincipal = actor(user);
  const resourceScope = { tenantId: user.userId, projectId: repo, resourceId: targetTask.taskId, repo, ref: execBranch, taskId: targetTask.taskId };
  const { idempotencyKey, requestId } = await deriveExecKeys({ turnId: turnId || targetTask.taskId, toolCallId: callId });
  const executionContext = createExecutionEnvelope({
    principal: execPrincipal,
    repo,
    ref: execBranch,
    taskId: targetTask.taskId,
    operation: "workspace.exec",
    authorization: { capabilitySet: execPrincipal.capabilitySet, resourceScope },
    control: { deadline: new Date(Date.now() + 300000).toISOString(), budget: {}, idempotencyKey },
    evidence: { traceId: crypto.randomUUID(), eventId: crypto.randomUUID(), evidenceRefs: [] },
  });
  const dispatchMs = Date.now() - startedMs;
  await emitThreadEvents(env, targetTask, [
    { type: "tool.call.started", data: { toolCallId: callId, tool: "workspace_exec", readOnly: true, read_only: true, execution_path: "runner", commands, args: summarizeToolPayload({ commands, readOnly: true, branch: execBranch, ...(branchFallback ? { branchFallback: { from: boundBranch, to: execBranch, reason: resolved.reason } } : {}) }, 400) } },
    { type: "command.started", data: { toolCallId: callId, index: 0, command: commandText, execution_path: "runner", read_only: true } },
  ]);
  const runnerStartedMs = Date.now();
  const res = await executeWorkspace({
    env,
    principal: execPrincipal,
    task: { ...targetTask, repo, branch: execBranch, ref: execBranch, executionContext, request_id: requestId },
    toolName: "workspace_exec",
    args: { commands, ...(Number.isFinite(timeoutMs) ? { timeout_ms: timeoutMs } : {}) },
    agentProvider: "agent",
    toolCallId: callId,
    turnId: turnId || targetTask.taskId,
    idempotencyKey,
    runnerDispatch,
    signal,
  });
  const runnerMs = Date.now() - runnerStartedMs;
  const outputLines = Array.isArray(res?.logs)
    ? res.logs.flatMap((line) => redactAllSecrets(String(line), env).split(/\r?\n/)).filter((l) => l.length > 0).slice(-200)
    : [];
  const finalOutput = fallbackNotice ? [fallbackNotice, ...outputLines].join("\n") : outputLines.join("\n");
  const durationMs = Date.now() - startedMs;
  const timing = { durationMs, dispatch_ms: dispatchMs, runner_ms: runnerMs, return_ms: Math.max(0, durationMs - dispatchMs - runnerMs), ...(modelMs !== null ? { model_ms: modelMs } : {}) };
  await emitThreadEvents(env, targetTask, [
    ...(finalOutput ? [{ type: "output", data: { toolCallId: callId, index: 0, stream: "stdout", lines: finalOutput.split(/\r?\n/) } }] : []),
    { type: "command.finished", data: { toolCallId: callId, index: 0, command: commandText, exitCode: res?.ok ? 0 : 1, execution_path: "runner", read_only: true, before_sha: res?.before_sha || null, after_sha: res?.after_sha || null, ...timing } },
    {
      type: "tool.call.finished",
      data: {
        toolCallId: callId, tool: "workspace_exec", ok: Boolean(res?.ok), readOnly: true, read_only: true, execution_path: "runner", commands,
        before_sha: res?.before_sha || null, after_sha: res?.after_sha || null,
        ...(res?.deduplicated ? { deduplicated: true } : {}),
        ...(branchFallback ? { branchFallback: { from: boundBranch, to: execBranch, reason: resolved.reason } } : {}),
        result: res?.ok ? (finalOutput.slice(0, 500) || "完成") : undefined,
        error: res?.ok ? undefined : String(res?.error || res?.status || "exec_failed").slice(0, 240),
        ...timing,
      },
    },
  ]);
  return { res, execBranch, output: finalOutput, branchFallback, executionPath: "runner", durationMs, dispatchMs, runnerMs };
}
