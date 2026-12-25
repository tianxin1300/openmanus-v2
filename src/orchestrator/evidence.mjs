import { auditFor, listCorrelationTaskIds } from "../audit/index.mjs";
import { buildLedgerFromTask, evaluateLedgerCompleteness } from "../audit/evidence-ledger.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { createExecutionEnvelope, isValidRepo, updateExecutionOperation } from "../contracts/v1/execution-context.mjs";
import { assertPolicyBinding, evaluatePolicy } from "../policy/index.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { json } from "../shared/http.mjs";
import { getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { getGitHubAppStatus, githubAppAccess } from "./github-app.mjs";

async function evidenceReadAccess(env, user, repo) {
  if (!isValidRepo(repo)) return { ok: false, status: 403, reason: "invalid_repository" };
  if (user.actorType !== "user") return githubAppAccess(env, user, repo);
  const response = await getGitHubAppStatus(env, { ...user, tenantId: user.tenantId || user.userId });
  const connection = await response.json();
  if (connection.status === "connected") return githubAppAccess(env, user, repo);
  if (connection.status !== "not_connected" && connection.status !== "needs_setup") {
    const unavailableStatus = response.status === 403 ? 403 : 503;
    return {
      ok: false, status: unavailableStatus, reason: "github_app_access_unavailable",
      message: unavailableStatus === 403
        ? "当前账号没有读取 GitHub App 授权状态的权限，因此未读取仓库证据。请检查账号权限后重试。"
        : "GitHub App 授权状态暂时无法核验，因此未读取仓库证据，也没有修改仓库。请检查 Installation 与审计服务状态后重试。",
    };
  }
  const historicalRepos = String(env.AUTH_ALLOWED_REPOS || "").split(",").map((item) => item.trim());
  return historicalRepos.includes(repo)
    ? { ok: true, historicalReadOnly: true }
    : { ok: false, status: 403, reason: "repository_not_available_for_history" };
}

function authorize(user, capability, resource) {
  return evaluatePolicy({
    principal: {
      tenantId: user.userId,
      userId: user.userId,
      actorId: user.actorId,
      capabilitySet: [capability],
      resourceScope: resource,
    },
    capability,
    resource,
  });
}

async function buildTaskEvidence(env, task) {
  const auditLedger = await auditFor(env, task).readLedger();
  const ledger = buildLedgerFromTask(task, auditLedger);
  const completeness = evaluateLedgerCompleteness(ledger, task);
  return { ledger, completeness };
}

export async function persistTerminalAuditOrPartial({
  env,
  task,
  events,
  patch,
  sideEffect,
  completeOp,
  partialOp,
  partialMessage,
  responseFields = {},
}) {
  const at = new Date().toISOString();
  const completeOpPatch = task.executionContext && completeOp
    ? { executionContext: updateExecutionOperation(task.executionContext, completeOp) }
    : {};
  const partialOpPatch = task.executionContext && partialOp
    ? { executionContext: updateExecutionOperation(task.executionContext, partialOp) }
    : {};
  try {
    for (const ev of events) {
      await auditFor(env, task).write(buildEventEnvelope(task, ev.type, ev.payload || {}));
    }
  } catch (auditErr) {
    const safeErr = redactAllSecrets(auditErr instanceof Error ? auditErr.message : String(auditErr), env);
    const recovery = {
      state: "partial",
      sideEffect,
      pendingEvents: events,
      error: safeErr,
      failedAt: at,
      attempts: 1,
      recoverable: true,
    };
    await auditFor(env, task).markPartial(recovery);
    await updateTaskRecord(env, task, "PARTIALLY_DELIVERED", {
      ...patch,
      auditState: "partial",
      auditRecovery: recovery,
      ...partialOpPatch,
    });
    return {
      ok: false,
      response: json({
        error: "audit_partial",
        status: "PARTIALLY_DELIVERED",
        auditState: "partial",
        recoverable: true,
        taskId: task.taskId,
        auditRecovery: recovery,
        message: partialMessage,
        ...responseFields,
      }, 503),
    };
  }
  const next = await updateTaskRecord(env, task, "DELIVERED", {
    ...patch,
    auditState: "complete",
    ...completeOpPatch,
  });
  return { ok: true, task: next };
}

export async function readTaskEvidence(id, url, env, user) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return json({ error: "repo_required" }, 400);
  const access = await evidenceReadAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: id };
  const policy = authorize(user, "task:read", resource);
  if (!policy.allowed) return json({ error: "policy_denied", reason: policy.reason }, 403);
  const task = await getTaskRecord(env, user.userId, repo, id);
  if (!task || task.userId !== user.userId || task.repo !== repo || task.taskId !== id) {
    return json({ error: "task_not_found" }, 404);
  }
  const { ledger, completeness } = await buildTaskEvidence(env, task);
  if (!completeness.ok) {
    return json({
      error: "evidence_incomplete",
      taskId: id,
      correlationId: ledger.correlation_id,
      auditState: completeness.state,
      completeness,
      recovery: ledger.recovery || null,
      ledger,
    }, 503);
  }
  return json({
    ok: true,
    taskId: id,
    correlationId: ledger.correlation_id,
    auditState: completeness.state,
    completeness,
    ledger,
  });
}

export async function queryEvidence(url, env, user) {
  const repo = url.searchParams.get("repo") || "";
  const taskId = (url.searchParams.get("taskId") || url.searchParams.get("task_id") || "").trim();
  const correlationId = (url.searchParams.get("correlationId") || url.searchParams.get("correlation_id") || "").trim();
  if (!repo) return json({ error: "repo_required" }, 400);
  const access = await evidenceReadAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。" }, access.status || 403);
  if (taskId) return readTaskEvidence(taskId, url, env, user);
  if (!correlationId) return json({ error: "task_id_or_correlation_id_required" }, 400);

  const resource = { tenantId: user.userId, projectId: repo, resourceId: "corr:" + correlationId };
  const policy = authorize(user, "task:read", resource);
  if (!policy.allowed) return json({ error: "policy_denied", reason: policy.reason }, 403);

  const taskIds = await listCorrelationTaskIds(env, user.userId, repo, correlationId);
  if (!taskIds.length) return json({ error: "evidence_not_found" }, 404);

  const entries = [];
  let allComplete = true;
  let overallState = "complete";
  for (const tid of taskIds) {
    const task = await getTaskRecord(env, user.userId, repo, tid);
    if (!task || task.userId !== user.userId || task.repo !== repo) continue;
    const { ledger, completeness } = await buildTaskEvidence(env, task);
    if (!completeness.ok) {
      allComplete = false;
      if (completeness.state === "partial" || overallState === "complete") overallState = completeness.state;
    }
    entries.push({ taskId: tid, ledger, completeness });
  }
  if (!entries.length) return json({ error: "evidence_not_found" }, 404);
  if (!allComplete) {
    return json({
      error: "evidence_incomplete",
      correlationId,
      auditState: overallState,
      entries,
    }, 503);
  }
  return json({
    ok: true,
    correlationId,
    auditState: "complete",
    entries,
  });
}

export async function recoverAudit(id, url, env, user) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return json({ error: "repo_required" }, 400);
  if (!isValidRepo(repo)) return json({ error: "invalid_repository" }, 403);
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "GitHub App 仓库授权校验未通过。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: id };
  const policy = authorize(user, "audit:append", resource);
  const task = await getTaskRecord(env, user.userId, repo, id);
  if (!task || task.userId !== user.userId || task.repo !== repo || task.taskId !== id) {
    return json({ error: "task_not_found" }, 404);
  }
  const envCtx = task.executionContext || createExecutionEnvelope({
    user: user.userId,
    repo,
    ref: task.ref || "main",
    taskId: id,
    parentTaskId: task.parentTaskId ?? null,
    operation: "audit.recover",
    policy,
  });
  const bindCheck = assertPolicyBinding({
    context: envCtx,
    policyDecision: policy,
    scope: { principal: user.userId, repo, ref: envCtx.ref, task: id },
  });
  if (!bindCheck.ok) return json({ error: "policy_denied", reason: bindCheck.reason }, 403);

  const recovery = task.auditRecovery;
  if (!recovery || task.auditState === "complete") {
    return readTaskEvidence(id, url, env, user);
  }

  const attempts = (Number(recovery.attempts) || 0) + 1;
  try {
    const pendingEvents = Array.isArray(recovery.pendingEvents)
      ? recovery.pendingEvents
      : (recovery.pendingEvent ? [recovery.pendingEvent] : []);
    for (const ev of pendingEvents) {
      await auditFor(env, task).write(buildEventEnvelope(task, ev.type, ev.payload || {}));
    }
    await auditFor(env, task).write(buildEventEnvelope(task, "task.audit.partial_recovered", {
      sideEffect: recovery.sideEffect || "unknown",
      attempts,
      branch: task.branch || null,
      headSha: task.headSha || null,
      prNumber: task.pr?.number || null,
      mergeSha: task.mergeSha || null,
      versionId: task.deployedVersionId || null,
    }));
    const targetStatus = task.status === "PARTIALLY_DELIVERED" ? "DELIVERED" : null;
    const updated = await updateTaskRecord(env, task, targetStatus, {
      auditState: "complete",
      auditRecovery: {
        ...recovery,
        state: "recovered",
        attempts,
        recoveredAt: new Date().toISOString(),
      },
    });
    const { ledger, completeness } = await buildTaskEvidence(env, updated);
    if (!completeness.ok) {
      return json({
        error: "evidence_incomplete",
        taskId: id,
        auditState: completeness.state,
        completeness,
        ledger,
      }, 503);
    }
    return json({ ok: true, recovered: true, taskId: id, status: updated.status, auditState: "complete", ledger });
  } catch (error) {
    const safeError = redactAllSecrets(error instanceof Error ? error.message : String(error), env);
    await updateTaskRecord(env, task, null, {
      auditState: "partial",
      auditRecovery: {
        ...recovery,
        state: "partial",
        attempts,
        lastError: safeError,
        lastAttemptAt: new Date().toISOString(),
      },
    }).catch(() => {});
    return json({
      error: "audit_recovery_failed",
      taskId: id,
      auditState: "partial",
      recoverable: true,
      message: safeError,
    }, 503);
  }
}
