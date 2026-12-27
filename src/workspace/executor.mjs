import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { auditFor } from "../audit/index.mjs";
import { createExecutionEnvelope } from "../contracts/v1/execution-context.mjs";
import {
  getBranch,
  readRepositoryFileContent,
  isFileNotFoundError,
  describeMissingFile,
  isValidRepoFormat,
  callGithubMcpTool,
} from "../tools/github.mjs";
import { isReadOnlyCommandBatch, validateCommandBatch } from "./command-policy.mjs";
import { applyWorkspaceChanges, sliceFileLineRange } from "./file-ops.mjs";
import { normalizeProviderName, WORKSPACE_TOOL_NAMES } from "./tools.mjs";
import { registerRunnerClaim, closeRunnerClaim } from "./runner-stream.mjs";
import { appendTaskEvents, updateTaskRecord, taskRecordStub } from "../workflow/task-store.mjs";
import { isBranchNotFoundError, buildBranchFallbackNotice } from "../orchestrator/branch-fallback.mjs";
import { createRunnerDispatch, waitForWorkspaceExecState } from "./runner-dispatch.mjs";
import { ExecIdempotencyRegistry, argsFingerprint, deriveExecKeys, requestIdForIdempotencyKey } from "./exec-idempotency.mjs";
const ALLOWED_TOOL_SET = new Set(WORKSPACE_TOOL_NAMES);
const execRegistry = new ExecIdempotencyRegistry();
export function clearExecIdempotencyRegistry() { execRegistry.clear(); }
function fail(message, code = "workspace_error") {
  const err = new Error(message);
  err.code = code;
  throw err;
}
function sha256Hex(text) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text ?? ""))).then((buf) =>
    [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("")
  );
}
function isProtectedBranch(branch) {
  const b = String(branch || "").trim();
  return !b || b === "main" || b === "master" || b.startsWith("main/") || b.startsWith("master/");
}
function stripModelActorFields(rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return {};
  const clean = { ...rawArgs };
  delete clean.actor_id;
  delete clean.actorId;
  delete clean.user_id;
  delete clean.userId;
  delete clean.tenant_id;
  delete clean.tenantId;
  return clean;
}
function deriveCapability(toolName, args = {}) {
  if (toolName === "workspace_read_range") return "github:read";
  // Read-only batches never need workspace:exec (and callers must not
  // self-grant it); mutating exec still requires the explicit capability.
  if (toolName === "workspace_exec") return !args.patch_blob_sha && isReadOnlyCommandBatch(args.commands) ? "github:read" : "workspace:exec";
  if (toolName === "workspace_snapshot") return "workspace:snapshot";
  if (toolName === "workspace_rollback") return "workspace:rollback";
  return "github:file:write";
}
function resolveSnapshotStore(task) {
  if (!Array.isArray(task.workspaceSnapshots)) task.workspaceSnapshots = [];
  return task.workspaceSnapshots;
}

export function createWorkspaceMcpAdapter({ env, repo, branch, scope, onMissingFile = null }) {
  const validatePath = (p) => {
    if (typeof p !== "string" || !p || p.startsWith("/") || p.includes("\\") || p.split("/").includes("..")) {
      fail("invalid_repository_path", "invalid_path");
    }
  };
  return {
    branch,
    validatePath,
    async getBranchHead() {
      const info = await getBranch(env, repo, branch, scope);
      return info?.commit?.sha || "";
    },
    async readFile(path) {
      try {
        const res = await readRepositoryFileContent(env, repo, branch, path, {}, scope);
        return typeof res?.content === "string" ? res.content : String(res ?? "");
      } catch (err) {
        if (onMissingFile && isFileNotFoundError(err)) {
          const info = await onMissingFile(path);
          throw new Error(info.message);
        }
        throw err;
      }
    },
    async createFile(path, content, message) {
      await callGithubMcpTool(env, "create_file", { repo, branch, path, content, message }, scope);
    },
    async patchFile(path, search, replace, message) {
      await callGithubMcpTool(env, "patch_file", { repo, branch, path, search, replace, message }, scope);
    },
    async deleteFile(path, message) {
      await callGithubMcpTool(env, "delete_file", { repo, branch, path, message }, scope);
    },
  };
}

async function createSnapshotRecord({ env, task, repo, branch, label, actorId, agentProvider, toolCallId, beforeSha, adapter }) {
  const headSha = beforeSha || (await adapter.getBranchHead());
  if (!headSha) fail("branch_head_missing", "branch_head_missing");
  const snapshotId = "snap-" + crypto.randomUUID().slice(0, 12);
  const contentHash = await sha256Hex(repo + ":" + branch + ":" + headSha);
  const record = {
    snapshot_id: snapshotId,
    label: String(label || "auto").slice(0, 120),
    repo,
    branch,
    commit_sha: headSha,
    content_hash: contentHash,
    created_at: new Date().toISOString(),
    created_by: actorId,
  };
  const list = resolveSnapshotStore(task);
  list.push(record);
  await auditFor(env, task).writeBound("workspace.snapshot.created", {
    actor_id: actorId,
    agent_provider: agentProvider,
    tool_call_id: toolCallId,
    tool_name: "workspace_snapshot",
    branch,
    before_sha: headSha,
    after_sha: headSha,
    changed_paths: [],
    snapshot_id: snapshotId,
    content_hash: contentHash,
    label: record.label,
  });
  return record;
}

export async function executeWorkspaceTool(input = {}) {
  const { toolName, task, principal, args = {}, toolCallId = "", turnId = null, idempotencyKey = null } = input;
  const keyMaterial = idempotencyKey || (turnId && toolCallId ? (await deriveExecKeys({ turnId, toolCallId })).idempotencyKey : null);
  if (toolName !== "workspace_exec" || !keyMaterial || !task?.taskId || !principal?.userId) {
    return executeWorkspaceToolInner(input);
  }
  const registryKey = [principal.userId, task.repo || "", task.taskId, keyMaterial].join("\0");
  const fingerprint = await argsFingerprint({ commands: args.commands || [], patch_blob_sha: args.patch_blob_sha || "", branch: task.branch || "" });
  const outcome = await execRegistry.run(registryKey, fingerprint, () => executeWorkspaceToolInner({ ...input, idempotencyKey: keyMaterial }));
  if (outcome.conflict) {
    return { ok: false, status: 409, error: "idempotency_key_conflict", idempotency_key: keyMaterial, logs: ["idempotency_key_conflict: same key with different commands"] };
  }
  return outcome.replayed ? { ...outcome.result, deduplicated: true, idempotent_replay: true } : outcome.result;
}

async function executeWorkspaceToolInner({
  env,
  principal,
  task,
  toolName,
  args = {},
  agentProvider = "unknown",
  toolCallId = "",
  turnId = null,
  idempotencyKey = null,
  runnerDispatch = null,
  restoreBranchRef = null,
  signal = null,
} = {}) {
  if (!ALLOWED_TOOL_SET.has(toolName)) {
    return { ok: false, error: "unsupported_workspace_tool:" + String(toolName || ""), status: 400 };
  }
  if (!principal?.userId) return { ok: false, error: "authenticated_principal_required", status: 401 };
  if (!task?.taskId || !task?.repo) return { ok: false, error: "task_context_required", status: 400 };
  if (!isValidRepoFormat(task.repo)) return { ok: false, error: "invalid_repository", status: 400 };

  // Server-enforced actor_id: never trust model-supplied identity fields.
  const actorId = String(principal.actorId || principal.userId);
  const providerName = normalizeProviderName(agentProvider);
  const callId = typeof toolCallId === "string" && toolCallId.trim() ? toolCallId.trim() : "tc-" + crypto.randomUUID().slice(0, 12);
  const cleanArgs = stripModelActorFields(args);
  const repo = task.repo;
  const branch = String(task.branch || "");
  const capability = deriveCapability(toolName, cleanArgs);
  const resource = { tenantId: principal.userId, projectId: repo, resourceId: task.taskId };

  const principalForPolicy = {
    tenantId: principal.userId, userId: principal.userId, actorId,
    capabilitySet: Array.isArray(principal.capabilitySet) ? principal.capabilitySet : [capability],
    resourceScope: resource,
  };
  let policyDecision = evaluatePolicy({ principal: principalForPolicy, capability, resource });
  // Read-only exec is satisfied by github:read or the stronger workspace:exec.
  if (!policyDecision.allowed && capability === "github:read" && principalForPolicy.capabilitySet.includes("workspace:exec")) {
    policyDecision = evaluatePolicy({ principal: principalForPolicy, capability: "workspace:exec", resource });
  }
  if (!policyDecision.allowed) {
    await auditFor(env, task).writeBound("workspace.exec.blocked", {
      actor_id: actorId,
      agent_provider: providerName,
      tool_call_id: callId,
      tool_name: toolName,
      reason: policyDecision.reason,
      changed_paths: [],
      snapshot_id: null,
    }).catch(() => {});
    return { ok: false, error: "policy_denied:" + policyDecision.reason, status: 403 };
  }

  const execCtx = task.executionContext || createExecutionEnvelope({
    user: principal.userId,
    repo,
    ref: task.ref || "main",
    taskId: task.taskId,
    parentTaskId: task.parentTaskId ?? null,
    operation: "workspace." + toolName,
    policy: policyDecision,
  });
  const bindCheck = assertPolicyBinding({
    context: execCtx,
    policyDecision,
    scope: { principal: principal.userId, repo, ref: execCtx.ref, task: task.taskId },
  });
  if (!bindCheck.ok) {
    return { ok: false, error: "policy_binding_denied:" + bindCheck.reason, status: 403 };
  }
  const patchBlobSha = String(cleanArgs.patch_blob_sha || "").trim(); if (patchBlobSha && !/^[0-9a-f]{40}$/.test(patchBlobSha)) return { ok: false, error: "invalid_patch_blob_sha", status: 400 };
  const isReadOnlyExec = toolName === "workspace_exec" && !patchBlobSha && isReadOnlyCommandBatch(cleanArgs.commands); let execBranch = branch || execCtx.ref || "main"; let branchFallback = null;
  if (execBranch && execBranch !== "main" && execBranch !== "master") { try { const live = await getBranch(env, repo, execBranch, { task }); if (!live?.commit?.sha) throw new Error("branch_not_found:" + execBranch); } catch (err) { if (isBranchNotFoundError(err)) { branchFallback = { from: execBranch, to: "main", reason: "branch_not_found", notice: buildBranchFallbackNotice({ branch: execBranch, reason: "branch_not_found" }) }; execBranch = "main"; } } }
  if (toolName !== "workspace_read_range" && !isReadOnlyExec && isProtectedBranch(branch)) {
    await auditFor(env, task).writeBound("workspace.exec.blocked", {
      actor_id: actorId, agent_provider: providerName, tool_call_id: callId, tool_name: toolName,
      branch, reason: "protected_branch_write_denied", changed_paths: [], snapshot_id: null,
    }).catch(() => {});
    return { ok: false, error: "protected_branch_write_denied", status: 403 };
  }
  if (branchFallback && !isReadOnlyExec && toolName !== "workspace_read_range" && isProtectedBranch(execBranch)) {
    await auditFor(env, task).writeBound("workspace.exec.blocked", { actor_id: actorId, agent_provider: providerName, tool_call_id: callId, tool_name: toolName, branch: execBranch, reason: "protected_branch_write_denied_after_fallback", changed_paths: [], snapshot_id: null, branch_fallback: branchFallback }).catch(() => {});
    return { ok: false, error: "protected_branch_write_denied", status: 403, branch_fallback: branchFallback };
  }

  const scope = { task }; const adapter = createWorkspaceMcpAdapter({ env, repo, branch: execBranch, scope, onMissingFile: (missingPath) => describeMissingFile(env, repo, execBranch, missingPath, scope) });

  if (toolName === "workspace_read_range") {
    const path = String(cleanArgs.path || "").trim();
    adapter.validatePath(path);
    const full = await readRepositoryFileContent(env, repo, execBranch, path, {}, scope);
    const range = sliceFileLineRange(full?.content || "", cleanArgs.start_line, cleanArgs.end_line);
    await auditFor(env, task).writeBound("workspace.tool.executed", {
      actor_id: actorId,
      agent_provider: providerName,
      tool_call_id: callId,
      tool_name: toolName,
      branch: execBranch,
      before_sha: full?.sha || null,
      after_sha: full?.sha || null,
      changed_paths: [],
      snapshot_id: null,
      path,
      start_line: range.start_line,
      end_line: range.end_line,
      truncated: range.truncated,
      ...(branchFallback ? { branch_fallback: branchFallback } : {}),
    });
    return { ok: true, tool: toolName, actor_id: actorId, agent_provider: providerName, tool_call_id: callId, path, sha: full?.sha || null, ...(branchFallback ? { branch_fallback: branchFallback } : {}), ...range };
  }

  if (toolName === "workspace_snapshot") {
    const snap = await createSnapshotRecord({
      env, task, repo, branch, label: cleanArgs.label || "manual",
      actorId, agentProvider: providerName, toolCallId: callId, adapter,
    });
    return { ok: true, tool: toolName, actor_id: actorId, agent_provider: providerName, tool_call_id: callId, ...snap };
  }

  if (toolName === "workspace_rollback") {
    const snapshotId = String(cleanArgs.snapshot_id || "").trim();
    const snap = resolveSnapshotStore(task).find((s) => s.snapshot_id === snapshotId && s.repo === repo && s.branch === branch);
    if (!snap) return { ok: false, error: "snapshot_not_found:" + snapshotId, status: 404 };
    const beforeSha = await adapter.getBranchHead();
    const refUpdater = restoreBranchRef || (async ({ repo: r, branch: b, sha }) => { await callGithubMcpTool(env, "update_ref", { repo: r, ref: "heads/" + b, sha, force: true }, scope); });
    await refUpdater({ repo, branch, sha: snap.commit_sha });
    const afterSha = await adapter.getBranchHead();
    const actualHash = await sha256Hex(repo + ":" + branch + ":" + afterSha);
    if (afterSha !== snap.commit_sha || actualHash !== snap.content_hash) {
      await auditFor(env, task).writeBound("workspace.rollback.failed", {
        actor_id: actorId,
        agent_provider: providerName,
        tool_call_id: callId,
        tool_name: toolName,
        branch,
        before_sha: beforeSha,
        after_sha: afterSha,
        expected_sha: snap.commit_sha,
        snapshot_id: snapshotId,
        changed_paths: [],
      });
      return { ok: false, error: "rollback_hash_mismatch", expectedSha: snap.commit_sha, actualSha: afterSha, status: 409 };
    }
    await auditFor(env, task).writeBound("workspace.rollback.completed", {
      actor_id: actorId,
      agent_provider: providerName,
      tool_call_id: callId,
      tool_name: toolName,
      branch,
      before_sha: beforeSha,
      after_sha: afterSha,
      changed_paths: [],
      snapshot_id: snapshotId,
      content_hash: actualHash,
      hash_verified: true,
    });
    return {
      ok: true, tool: toolName, actor_id: actorId, agent_provider: providerName, tool_call_id: callId,
      snapshot_id: snapshotId, before_sha: beforeSha, after_sha: afterSha, content_hash: actualHash, hash_verified: true,
    };
  }

  if (toolName === "workspace_edit" || toolName === "workspace_delete") {
    const beforeSha = await adapter.getBranchHead();
    const snap = await createSnapshotRecord({
      env, task, repo, branch, label: "pre-" + toolName,
      actorId, agentProvider: providerName, toolCallId: callId, beforeSha, adapter,
    });
    const patch = toolName === "workspace_delete"
      ? { path: cleanArgs.path, action: "delete", message: cleanArgs.message || "chore: delete file per task" }
      : { path: cleanArgs.path, action: cleanArgs.action, content: cleanArgs.content, search: cleanArgs.search, replace: cleanArgs.replace, message: cleanArgs.message };
    const result = await applyWorkspaceChanges(adapter, beforeSha, [patch]);
    const changedPaths = result.changes.map((c) => c.path);
    const eventType = toolName === "workspace_delete" ? "workspace.file.deleted" : "workspace.tool.executed";
    await auditFor(env, task).writeBound(eventType, {
      actor_id: actorId,
      agent_provider: providerName,
      tool_call_id: callId,
      tool_name: toolName,
      branch,
      before_sha: beforeSha,
      after_sha: result.headSha,
      changed_paths: changedPaths,
      snapshot_id: snap.snapshot_id,
    });
    return {
      ok: true, tool: toolName, actor_id: actorId, agent_provider: providerName, tool_call_id: callId,
      snapshot_id: snap.snapshot_id, before_sha: beforeSha, after_sha: result.headSha,
      changed_paths: changedPaths, changes: result.changes,
    };
  }

  // workspace_exec via GitHub Actions Runner
  const cmdCheck = validateCommandBatch(cleanArgs.commands);
  if (!cmdCheck.ok) {
    await auditFor(env, task).writeBound("workspace.exec.blocked", {
      actor_id: actorId,
      agent_provider: providerName,
      tool_call_id: callId,
      tool_name: toolName,
      branch,
      reason: cmdCheck.reason,
      blocked_command: cmdCheck.blockedCommand || "",
      changed_paths: [],
      snapshot_id: null,
    });
    return { ok: false, error: cmdCheck.reason, blockedCommand: cmdCheck.blockedCommand || "", status: 403 };
  }
  const beforeSha = await adapter.getBranchHead();
  const snap = isReadOnlyExec ? null : await createSnapshotRecord({
    env, task, repo, branch: execBranch, label: "pre-workspace_exec",
    actorId, agentProvider: providerName, toolCallId: callId, beforeSha, adapter,
  });
  const timeoutMs = Math.min(300000, Math.max(1000, Number(cleanArgs.timeout_ms) || 120000));
  const timeoutSec = Math.min(300, Math.max(10, Math.ceil(timeoutMs / 1000)));
  const dispatch = runnerDispatch || createRunnerDispatch({ env, task, scope });
  const execStartedMs = Date.now();
  const warnings = [];
  if (branchFallback) warnings.push({ code: "branch_fallback", message: branchFallback.notice });
  // Only explicitly supplied request ids bind to dispatch; internal UUID correlation ids do not.
  const explicitRequestId = typeof task?.request_id === "string" ? task.request_id.trim() : "";
  const explicitRequestIdCamel = typeof task?.requestId === "string" ? task.requestId.trim() : "";
  if (explicitRequestId && explicitRequestIdCamel && explicitRequestId !== explicitRequestIdCamel) {
    return { ok: false, status: "failed", error: "request_id_mismatch", branch: execBranch, run_url: null, logs: ["request_id_mismatch"], ...(warnings.length ? { warnings } : {}) };
  }
  const boundRequestId = explicitRequestId || explicitRequestIdCamel;
  if (boundRequestId && !/^mcp-[0-9a-f]{48}$/.test(boundRequestId)) {
    return { ok: false, status: "failed", error: "invalid_request_id", request_id: boundRequestId, branch: execBranch, run_url: null, logs: ["invalid_request_id"], ...(warnings.length ? { warnings } : {}) };
  }
  const derivedKeys = turnId ? await deriveExecKeys({ turnId, toolCallId: callId }) : null;
  const effectiveIdempotencyKey = idempotencyKey || derivedKeys?.idempotencyKey || null;
  const requestId = boundRequestId || derivedKeys?.requestId
    || (effectiveIdempotencyKey ? await requestIdForIdempotencyKey(effectiveIdempotencyKey) : null)
    || ("mcp-" + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join(""));
  let startData = null;
  const taskStub = taskRecordStub(env, task.userId, repo, task.taskId);
  if (!runnerDispatch) {
    const startResponse = await taskStub.fetch("https://task.internal/workspace-exec/start", {
      method: "POST", body: JSON.stringify({ taskId: task.taskId, repo, toolCallId: callId, requestId, branch: execBranch, snapshotSha: beforeSha, timeoutMs, readOnly: isReadOnlyExec, idempotencyKey: effectiveIdempotencyKey, argsFingerprint: await argsFingerprint({ commands: cmdCheck.commands.map((c) => c.command), patch_blob_sha: patchBlobSha, branch: execBranch }) }),
    });
    startData = await startResponse.json().catch(() => ({}));
    if (startResponse.status === 409 || startData.error === "idempotency_key_conflict") {
      return { ok: false, status: 409, error: "idempotency_key_conflict", branch: execBranch, request_id: requestId, idempotency_key: effectiveIdempotencyKey, logs: ["idempotency_key_conflict"] };
    }
    if (!startResponse.ok) return { ok: false, status: "failed", error: startData.error || "workspace_exec_schedule_failed_http_" + startResponse.status, branch: execBranch, request_id: requestId, logs: ["workspace_exec_schedule_failed"] };
  }
  const alreadyStarted = Boolean(startData?.alreadyStarted);
  const claim = alreadyStarted ? { ok: true, claimId: "", tenantKey: "" } : await registerRunnerClaim(env, { ...task, branch: execBranch }, callId);
  if (!claim?.ok) {
    const reason = claim?.reason || "runner_claim_failed";
    if (!runnerDispatch) await taskStub.fetch("https://task.internal/workspace-exec/finish", {
      method: "POST", body: JSON.stringify({ toolCallId: callId, status: "failed", error: reason }),
    }).catch(() => {});
    return { ok: false, status: "failed", error: reason, branch: execBranch, request_id: requestId, logs: [claim?.message || reason] };
  }
  const startEvents = alreadyStarted ? [] : [{ type: "exec.started", data: { toolCallId: callId, branch: execBranch, readOnly: isReadOnlyExec, read_only: isReadOnlyExec, execution_path: "runner", commands: cmdCheck.commands.map((c) => c.command) } }];
  const startPersist = startEvents.length ? await appendTaskEvents(env, task, startEvents) : null;
  if (startPersist && startPersist.ok === false) warnings.push({ code: startPersist.error || "event_persist_failed", message: startPersist.message || "事件日志持久化失败。" });
  let execResult;
  const dispatchStartedMs = Date.now();
  try {
    execResult = alreadyStarted
      ? await waitForWorkspaceExecState({ stub: taskStub, toolCallId: callId, timeoutMs, snapshotSha: beforeSha, signal, onCancelRun: (runId) => callGithubMcpTool(env, "cancel_run", { repo, run_id: runId }, scope) })
      : await dispatch({
      repo, branch: execBranch, readOnly: isReadOnlyExec, taskId: task.taskId, toolCallId: callId, requestId,
      claimId: claim?.ok ? claim.claimId : "", tenantKey: claim?.ok ? claim.tenantKey : "",
        commands: cmdCheck.commands, timeoutMs, timeoutSec, snapshotSha: beforeSha, patchBlobSha, signal,
      });
  } catch (error) {
    const detail = String(error instanceof Error ? error.message : error || "workspace_dispatch_failed").slice(0, 240);
    execResult = {
      status: "failed",
      error: detail || "workspace_dispatch_failed",
      afterSha: beforeSha,
      changedPaths: [],
      logs: [detail || "workspace_dispatch_failed"],
    };
    if (!runnerDispatch && !alreadyStarted) {
      await taskRecordStub(env, task.userId, repo, task.taskId).fetch("https://task.internal/workspace-exec/finish", {
        method: "POST", body: JSON.stringify({ toolCallId: callId, status: "failed", error: detail || "workspace_dispatch_failed" }),
      }).catch(() => {});
    }
  }
  if (!runnerDispatch && !alreadyStarted && ["timed_out", "cancelled", "failed"].includes(execResult?.status)) {
    await taskStub.fetch("https://task.internal/workspace-exec/finish", {
      method: "POST", body: JSON.stringify({ toolCallId: callId, status: execResult.status, error: execResult.error || execResult.status }),
    }).catch((error) => console.error("workspace_exec_terminal_persist_failed", task.taskId, callId, String(error?.message || error)));
  }
  const runnerElapsedMs = Date.now() - dispatchStartedMs;
  let cancelled = execResult?.status === "cancelled";
  if (execResult?.status === "timed_out" && execResult?.runId) {
    try { await callGithubMcpTool(env, "cancel_run", { repo, run_id: Number(execResult.runId) }, scope); cancelled = true; }
    catch { cancelled = false; }
  }
  const afterSha = execResult?.afterSha || (await adapter.getBranchHead()) || beforeSha;
  const changedPaths = Array.isArray(execResult?.changedPaths) ? execResult.changedPaths : [];
  const execStatus = execResult?.status || "completed";
  const streamed = await closeRunnerClaim(env, { ...task, branch: execBranch }, callId);
  if (execResult?.claimReason && !warnings.some((w) => w.code === execResult.claimReason)) {
    const isMissingToken = /missing_access|missing_claim|token_missing/.test(execResult.claimReason);
    warnings.push({ code: execResult.claimReason, message: isMissingToken ? "推送令牌缺失或认领凭据未配置（" + execResult.claimReason + "），已保留最终日志尾部兜底。" : "Runner 认领失败（" + execResult.claimReason + "），已保留最终日志尾部兜底。" });
  }
  if (execResult?.streamWarning) warnings.push({ code: "stream_warning", message: execResult.streamWarning });
  if (streamed.tokenExpired) warnings.push({ code: "stream_token_expired", message: "实时推送令牌已过期，已补齐最终日志尾部。" });
  else if (streamed.degraded) warnings.push({ code: "stream_delivery_degraded", message: "实时推送中断或降级，已补齐最终日志尾部。" });
  else if (!streamed.claimed && !streamed.received && !execResult?.claimReason && !warnings.length && execStatus === "failed") warnings.push({ code: "stream_token_missing_or_no_events", message: "未收到实时推送输出（可能推送令牌缺失），已回退为最终日志尾部兜底。" });
  const streamIncomplete = !streamed.received || streamed.tokenExpired || streamed.degraded || !streamed.streamComplete || execStatus === "timed_out";
  const fallbackLines = streamIncomplete ? (Array.isArray(execResult?.logs) ? execResult.logs : [])
    .flatMap((item) => (typeof item === "string" ? item : JSON.stringify(item)).split(/\r?\n/)).slice(-200) : [];
  const realWarnings = warnings.filter((w) => w.code !== "branch_fallback" && !(streamed.claimed && w.code === "stream_warning"));
  const endPersist = await appendTaskEvents(env, task, [
    ...realWarnings.map((w) => ({ type: "stream.warning", data: { toolCallId: callId, code: w.code, message: w.message } })),
    ...(fallbackLines.length ? [{ type: "output", data: { toolCallId: callId, stream: "log", tail: true, partialRecovery: streamed.received > 0, lines: fallbackLines } }] : []),
    { type: "exec.finished", data: { toolCallId: callId, requestId, status: execStatus, durationMs: Date.now() - execStartedMs, dispatch_ms: dispatchStartedMs - execStartedMs, runner_ms: runnerElapsedMs, return_ms: Math.max(0, Date.now() - execStartedMs - runnerElapsedMs - (dispatchStartedMs - execStartedMs)), execution_path: "runner", read_only: isReadOnlyExec, ...(alreadyStarted ? { deduplicated: true } : {}), before_sha: beforeSha, afterSha, changedPaths, streamBatches: Number(execResult?.streamBatches) || 0, runId: execResult?.runId || null, runUrl: execResult?.runUrl || null } },
  ]);
  if (endPersist && endPersist.ok === false) { const w = { code: endPersist.error || "event_persist_failed", message: endPersist.message || "事件日志持久化失败。" }; warnings.push(w); realWarnings.push(w); }
  const streamWarningText = realWarnings.length ? [...new Set(realWarnings.map((w) => w.message))].join("；") : null;
  if (streamWarningText) {
    task.streamWarning = streamWarningText;
    await updateTaskRecord(env, task, null, { streamWarning: streamWarningText }).catch((err) => console.error("stream_warning_snapshot_persist_failed", task?.taskId || "", err instanceof Error ? err.message : String(err)));
  }
  await auditFor(env, task).writeBound("workspace.tool.executed", {
    actor_id: actorId, agent_provider: providerName, tool_call_id: callId, tool_name: toolName,
    branch: execBranch, before_sha: beforeSha, after_sha: afterSha, changed_paths: changedPaths,
    snapshot_id: snap?.snapshot_id || null, exec_status: execStatus, read_only: isReadOnlyExec,
    execution_path: "runner", duration_ms: Date.now() - execStartedMs, runner_ms: runnerElapsedMs,
    ...(alreadyStarted ? { deduplicated: true } : {}),
    ...(effectiveIdempotencyKey ? { idempotency_key: effectiveIdempotencyKey } : {}),
    request_id: requestId, execution_path: "runner", duration_ms: Date.now() - execStartedMs, runner_ms: runnerElapsedMs,
    ...(effectiveIdempotencyKey ? { idempotency_key: effectiveIdempotencyKey } : {}),
    ...(alreadyStarted ? { deduplicated: true, idempotent_replay: true } : {}),
    ...(execResult?.runId ? { run_id: execResult.runId } : {}),
    ...(cancelled ? { cancelled: true } : {}),
  });
  return {
    ok: execStatus !== "failed" && execStatus !== "timed_out",
    tool: toolName, actor_id: actorId, agent_provider: providerName, tool_call_id: callId,
    snapshot_id: snap?.snapshot_id || null, before_sha: beforeSha, after_sha: afterSha,
    changed_paths: changedPaths, status: execStatus, read_only: isReadOnlyExec,
    ...(branchFallback ? { branch_fallback: branchFallback } : {}),
    request_id: requestId, execution_path: "runner", duration_ms: Date.now() - execStartedMs, runner_ms: runnerElapsedMs,
    ...(effectiveIdempotencyKey ? { idempotency_key: effectiveIdempotencyKey } : {}),
    ...(alreadyStarted ? { deduplicated: true, idempotent_replay: true } : {}),
    ...(execResult?.runId ? { run_id: execResult.runId } : {}),
    ...(cancelled ? { cancelled: true } : {}),
    run_url: execResult?.runUrl || null, stream_batches: Number(execResult?.streamBatches) || 0,
    error: execResult?.error || null,
    logs: Array.isArray(execResult?.logs) ? execResult.logs : [],
    ...(streamWarningText ? { stream_warning: streamWarningText, stream_warnings: warnings } : {}),
  };
}