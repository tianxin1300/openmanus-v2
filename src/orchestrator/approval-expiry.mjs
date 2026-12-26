import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { removeTaskIndexEntry, updateTaskRecord } from "../workflow/task-store.mjs";
import { evaluatePolicy } from "../policy/index.mjs";
import { json } from "../shared/http.mjs";
import { owned } from "./tasks.mjs";
import { scheduleTaskAlarm } from "../workflow/alarm-scheduler.mjs";

export const APPROVAL_TTL_MS = 6 * 60 * 60 * 1000;
const RUNNING_STATUSES = new Set(["RECEIVED", "CONTEXT_BOUND", "PLANNED", "AUTHORIZED", "ASSIGNED", "EXECUTING", "VERIFYING"]);

export function computeApprovalExpiresAt(nowMs = Date.now()) {
  return new Date(nowMs + APPROVAL_TTL_MS).toISOString();
}

export function getApprovalExpiresAtMs(task) {
  const explicit = Date.parse(task?.approvalExpiresAt || "");
  if (Number.isFinite(explicit)) return explicit;
  const base = Date.parse(task?.statusChangedAt || task?.updatedAt || task?.createdAt || "");
  return Number.isFinite(base) ? base + APPROVAL_TTL_MS : NaN;
}

export function isApprovalExpired(task, nowMs = Date.now()) {
  if (!task || task.status !== "AWAITING_APPROVAL") return false;
  const expiresMs = getApprovalExpiresAtMs(task);
  return Number.isFinite(expiresMs) && nowMs >= expiresMs;
}

export function buildApprovalExpiredPatch(task, nowMs = Date.now(), { manual = false } = {}) {
  const expiredAt = new Date(nowMs).toISOString();
  const expiresMs = getApprovalExpiresAtMs(task);
  const approvalExpiresAt = Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : expiredAt;
  const message = manual
    ? "已手动设为过期并从待办列表移除；Diff、PR 与审计证据仍保留可查。"
    : "等待审批已超过 6 小时，审批已过期并从待办列表移除；Diff、PR 与审计证据仍保留可查。";
  const stepError = manual ? "已手动设为过期" : "等待审批已过期（超过 6 小时）";
  const steps = (Array.isArray(task?.steps) ? task.steps : []).map((step) =>
    step?.id === "server-approval"
      ? { ...step, status: "failed", endedAt: expiredAt, error: stepError }
      : step
  );
  const messages = Array.isArray(task?.messages) ? task.messages : [];
  const hasNotice = messages.some((m) => m?.metaType === "approval_expired");
  return {
    status: "EXPIRED",
    patch: {
      expiredAt,
      approvalExpiresAt,
      error: message,
      pendingAction: null,
      steps,
      messages: hasNotice ? messages : [...messages, { role: "assistant", metaType: "approval_expired", content: message, at: expiredAt }],
    },
  };
}

export async function scheduleApprovalExpiryAlarm(state, task, nowMs = Date.now()) {
  if (!task || task.status !== "AWAITING_APPROVAL" || task.ci?.status === "pending" || task.deployStatus === "pending") return false;
  if (!state?.storage?.setAlarm) return false;
  const expiresMs = getApprovalExpiresAtMs(task);
  const targetMs = Number.isFinite(expiresMs) ? Math.max(nowMs + 500, expiresMs) : nowMs + APPROVAL_TTL_MS;
  await scheduleTaskAlarm(state.storage, "approval-expiry", targetMs);
  return true;
}

export async function expireTaskIfNeeded(env, task, { nowMs = Date.now(), persistDirect = null } = {}) {
  if (!isApprovalExpired(task, nowMs)) return { expired: false, task };
  const { status, patch } = buildApprovalExpiredPatch(task, nowMs);
  let auditError = null;
  try {
    await auditFor(env, task).write(buildEventEnvelope(task, "task.approval.expired", {
      prNumber: task.pr?.number || null,
      headSha: task.headSha || null,
      approvalExpiresAt: patch.approvalExpiresAt,
      expiredAt: patch.expiredAt,
      reason: "ttl_expired",
    }));
  } catch (err) {
    auditError = err instanceof Error ? err.message : String(err);
    console.error("approval_expiry_audit_failed", task?.taskId, auditError);
  }
  const next = persistDirect
    ? await persistDirect(status, patch)
    : await updateTaskRecord(env, task, status, patch);
  await removeTaskIndexEntry(env, task.userId, task.repo, task.taskId);
  return { expired: true, task: next, auditError };
}

function canAudit(user, resource) {
  return evaluatePolicy({
    principal: { tenantId: user.userId, userId: user.userId, actorId: user.actorId, capabilitySet: ["audit:append"], resourceScope: resource },
    capability: "audit:append",
    resource,
  }).allowed;
}

export async function expireTaskManually(id, url, env, user) {
  const r = await owned(id, url, env, user, "task:cancel", { localOnly: true });
  if (r.error) return r.error;
  if (r.task.status === "EXPIRED") {
    return json({ taskId: id, repo: r.repo, status: "EXPIRED", expired: true, alreadyExpired: true, task: r.task });
  }
  if (RUNNING_STATUSES.has(r.task.status)) {
    return json({ error: "task_running_not_expirable", message: "运行中的任务不能设为过期，请先取消或等待完成。", status: r.task.status }, 409);
  }
  if (r.task.status !== "AWAITING_APPROVAL") {
    return json({ error: "task_not_awaiting_approval", message: "仅等待审批的任务可以手动设为过期。", status: r.task.status }, 409);
  }
  if (!canAudit(user, r.resource)) {
    return json({ error: "policy_denied" }, 403);
  }
  const { status, patch } = buildApprovalExpiredPatch(r.task, Date.now(), { manual: true });
  try {
    await auditFor(env, r.task).write(buildEventEnvelope(r.task, "task.approval.expired", {
      prNumber: r.task.pr?.number || null,
      headSha: r.task.headSha || null,
      approvalExpiresAt: patch.approvalExpiresAt,
      expiredAt: patch.expiredAt,
      reason: "manual_expiry",
      expiredBy: user.userId,
    }));
  } catch {
    return json({ error: "audit_unavailable", message: "过期前审计写入失败，已停止操作。" }, 503);
  }
  const next = await updateTaskRecord(env, r.task, status, patch);
  await removeTaskIndexEntry(env, r.task.userId, r.task.repo, r.task.taskId);
  return json({ taskId: id, repo: r.repo, status: next.status, expired: true, reason: "manual_expiry", task: next });
}
