import { getTaskRecord, updateTaskRecord } from "../workflow/task-store.mjs";
import { evaluatePolicy } from "../policy/index.mjs";
import { auditFor } from "../audit/index.mjs";
import { json } from "../shared/http.mjs";
import { listPullRequestFiles, mergePullRequest, requiresDeployment } from "../tools/github.mjs";
import { redactAllSecrets } from "../providers/keys.mjs";

function authorize(user, capability, resource) {
  return evaluatePolicy({
    principal: { tenantId: user.userId, userId: user.userId, actorId: user.actorId, capabilitySet: [capability], resourceScope: resource },
    capability,
    resource,
  });
}

async function owned(id, url, env, user, capability) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return { error: json({ error: "repo_required" }, 400) };
  const resource = { tenantId: user.userId, projectId: repo, resourceId: id };
  const policy = authorize(user, capability, resource);
  if (!policy.allowed) return { error: json({ error: "policy_denied" }, 403) };
  const task = await getTaskRecord(env, user.userId, repo, id);
  if (!task || task.userId !== user.userId || task.repo !== repo || task.taskId !== id) {
    return { error: json({ error: "task_not_found" }, 404) };
  }
  return { task, repo, resource };
}

export async function readTask(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:read");
  return r.error || json(r.task);
}

export async function readDiff(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:read");
  return r.error || json({ taskId: id, diff: r.task.diff || [], headSha: r.task.headSha, pr: r.task.pr });
}

export async function approveTask(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:approve");
  if (r.error) return r.error;
  if (r.task.status !== "AWAITING_APPROVAL") return json({ error: "task_not_awaiting_approval" }, 409);
  if (r.task.approvedAt || r.task.mergeSha) return json({ error: "approval_already_recorded" }, 409);
  const prNumber = r.task.pr?.number;
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    return json({ error: "pr_missing", message: "未找到关联 PR 编号", status: r.task.status }, 409);
  }
  const auditDecision = authorize(user, "audit:append", r.resource);
  const advanceDecision = authorize(user, "task:advance", r.resource);
  const mergeDecision = authorize(user, "github:pr:merge", r.resource);
  if (!auditDecision.allowed || !advanceDecision.allowed || !mergeDecision.allowed) {
    return json({ error: "policy_denied" }, 403);
  }

  let merged;
  try {
    merged = await mergePullRequest(env, r.repo, prNumber, {
      sha: typeof r.task.headSha === "string" && r.task.headSha ? r.task.headSha : undefined,
      mergeMethod: "squash",
      commitTitle: "[V2 Task] " + String(r.task.instruction || ("PR #" + prNumber)).slice(0, 72),
    });
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const safeError = redactAllSecrets(raw, env);
    await auditFor(env, r.task).write({
      eventId: crypto.randomUUID(),
      type: "git.pr.merge_failed",
      occurredAt: new Date().toISOString(),
      tenantId: user.userId,
      taskId: id,
      correlationId: r.task.correlationId,
      schemaVersion: "v1",
      payload: { prNumber, error: safeError },
    });
    return json({ error: "pr_merge_failed", message: safeError, status: "AWAITING_APPROVAL" }, 409);
  }

  let paths = Array.isArray(r.task.diff) ? r.task.diff.map((d) => d?.path).filter(Boolean) : [];
  if (!paths.length) {
    try { paths = await listPullRequestFiles(env, r.repo, prNumber); } catch { paths = []; }
  }
  const needsDeploy = requiresDeployment(paths);
  const at = new Date().toISOString();
  await auditFor(env, r.task).write({
    eventId: crypto.randomUUID(),
    type: "task.approved",
    occurredAt: at,
    tenantId: user.userId,
    taskId: id,
    correlationId: r.task.correlationId,
    schemaVersion: "v1",
    payload: { prNumber, mergeSha: merged.sha, needsDeploy },
  });
  await auditFor(env, r.task).write({
    eventId: crypto.randomUUID(),
    type: "git.pr.merged",
    occurredAt: at,
    tenantId: user.userId,
    taskId: id,
    correlationId: r.task.correlationId,
    schemaVersion: "v1",
    payload: { prNumber, mergeSha: merged.sha, needsDeploy },
  });

  const steps = (r.task.steps || []).map((s) =>
    s.id === "server-approval"
      ? { ...s, status: "completed", evidence: { approvedBy: user.userId, at, prNumber, mergeSha: merged.sha } }
      : s
  );
  const next = await updateTaskRecord(env, r.task, "DELIVERED", {
    approvedAt: at,
    approvedBy: user.userId,
    mergedAt: at,
    mergeSha: merged.sha,
    needsDeploy,
    deployRequestedAt: null,
    pr: { ...r.task.pr, merged: true, mergeSha: merged.sha },
    steps,
  });

  return json({
    taskId: id,
    status: next.status,
    approved: true,
    merged: true,
    prNumber,
    mergeSha: merged.sha,
    needsDeploy,
    message: needsDeploy
      ? "PR #" + prNumber + " 已合并（" + merged.sha.slice(0, 8) + "）。此次变更涉及 V2 自身代码，需要单独授权部署。"
      : "PR #" + prNumber + " 已合并（" + merged.sha.slice(0, 8) + "）。此次仅为文档变更，无需部署。",
  });
}

export async function requestDeploy(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:approve");
  if (r.error) return r.error;
  if (r.task.status !== "DELIVERED" || !r.task.mergeSha) return json({ error: "task_not_merged" }, 409);
  if (!r.task.needsDeploy) return json({ error: "deploy_not_needed_for_docs" }, 409);
  const auditDecision = authorize(user, "audit:append", r.resource);
  const advanceDecision = authorize(user, "task:advance", r.resource);
  if (!auditDecision.allowed || !advanceDecision.allowed) return json({ error: "policy_denied" }, 403);
  if (r.task.deployRequestedAt) {
    return json({
      taskId: id,
      deployRequested: true,
      deployRequestedAt: r.task.deployRequestedAt,
      mergeSha: r.task.mergeSha,
      message: "部署请求已记录（合并 SHA：" + r.task.mergeSha.slice(0, 8) + "），等待部署执行端发布。",
    });
  }
  const at = new Date().toISOString();
  await auditFor(env, r.task).write({
    eventId: crypto.randomUUID(),
    type: "task.deploy.requested",
    occurredAt: at,
    tenantId: user.userId,
    taskId: id,
    correlationId: r.task.correlationId,
    schemaVersion: "v1",
    payload: { prNumber: r.task.pr?.number, mergeSha: r.task.mergeSha },
  });
  await updateTaskRecord(env, r.task, "DELIVERED", { deployRequestedAt: at });
  return json({
    taskId: id,
    deployRequested: true,
    deployRequestedAt: at,
    mergeSha: r.task.mergeSha,
    message: "已记录部署授权请求（合并 SHA：" + r.task.mergeSha.slice(0, 8) + "）。部署保持独立控制，请在确认后执行线上发布。",
  });
}

export async function cancelTask(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:cancel");
  if (r.error) return r.error;
  if (["AWAITING_APPROVAL", "DELIVERED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(r.task.status)) {
    return json({ error: "task_not_cancellable" }, 409);
  }
  const auditDecision = authorize(user, "audit:append", r.resource);
  const advanceDecision = authorize(user, "task:advance", r.resource);
  if (!auditDecision.allowed || !advanceDecision.allowed) return json({ error: "policy_denied" }, 403);
  await auditFor(env, r.task).write({
    eventId: crypto.randomUUID(),
    type: "task.cancel.requested",
    occurredAt: new Date().toISOString(),
    tenantId: user.userId,
    taskId: id,
    correlationId: r.task.correlationId,
    schemaVersion: "v1",
    payload: {},
  });
  const next = await updateTaskRecord(env, r.task, "CANCELLED", { cancelRequestedAt: new Date().toISOString() });
  return json({ taskId: id, status: next.status });
}
