import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { createExecutionEnvelope, isValidRepo, updateExecutionOperation } from "../contracts/v1/execution-context.mjs";
import { assertPolicyBinding, evaluatePolicy } from "../policy/index.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";
import { json } from "../shared/http.mjs";
import { getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { githubAppAccess } from "./github-app.mjs";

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

export async function recoverAudit(id, url, env, user) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return json({ error: "repo_required" }, 400);
  if (!isValidRepo(repo)) return json({ error: "invalid_repository" }, 403);
  const access = await githubAppAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason }, access.status || 403);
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
    return json({ ok: true, recovered: false, taskId: id, status: task.status, auditState: task.auditState || "complete" });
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
    return json({ ok: true, recovered: true, taskId: id, status: updated.status, auditState: "complete" });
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
