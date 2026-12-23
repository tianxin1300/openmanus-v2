import { getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { auditFor, listCorrelationTaskIds } from "../audit/index.mjs";
import { buildLedgerFromTask, evaluateLedgerCompleteness } from "../audit/evidence-ledger.mjs";
import { evaluatePolicy, assertPolicyBinding } from "../policy/index.mjs";
import { createExecutionEnvelope } from "../contracts/v1/execution-context.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { json } from "../shared/http.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";

function repoAllowed(repo, env) {
  const parts = (repo || "").split("/");
  return (
    parts.length === 2 &&
    parts.every((p) => /^[A-Za-z0-9_.-]+$/.test(p)) &&
    String(env.AUTH_ALLOWED_REPOS || "").split(",").map((x) => x.trim()).includes(repo)
  );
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

export async function readTaskEvidence(id, url, env, user) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return json({ error: "repo_required" }, 400);
  if (!repoAllowed(repo, env)) return json({ error: "repository_not_allowlisted" }, 403);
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
  if (!repoAllowed(repo, env)) return json({ error: "repository_not_allowlisted" }, 403);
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
  if (!repoAllowed(repo, env)) return json({ error: "repository_not_allowlisted" }, 403);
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
    await updateTaskRecord(env, task, targetStatus, {
      auditState: "complete",
      auditRecovery: {
        ...recovery,
        state: "recovered",
        attempts,
        recoveredAt: new Date().toISOString(),
      },
    });
    const { ledger, completeness } = await buildTaskEvidence(env, task);
    if (!completeness.ok) {
      return json({
        error: "evidence_incomplete",
        taskId: id,
        auditState: completeness.state,
        completeness,
        ledger,
      }, 503);
    }
    return json({ ok: true, recovered: true, taskId: id, status: task.status, auditState: "complete", ledger });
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
