import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { removeTaskIndexEntry, updateTaskRecord } from "../workflow/task-store.mjs";

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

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

export function buildApprovalExpiredPatch(task, nowMs = Date.now()) {
  const expiredAt = new Date(nowMs).toISOString();
  const expiresMs = getApprovalExpiresAtMs(task);
  const approvalExpiresAt = Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : expiredAt;
  const message = "等待审批已超过 24 小时，审批已过期并从待办列表移除；Diff、PR 与审计证据仍保留可查。";
  const steps = (Array.isArray(task?.steps) ? task.steps : []).map((step) =>
    step?.id === "server-approval"
      ? { ...step, status: "failed", endedAt: expiredAt, error: "等待审批已过期（超过 24 小时）" }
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
  await state.storage.setAlarm(targetMs);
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
