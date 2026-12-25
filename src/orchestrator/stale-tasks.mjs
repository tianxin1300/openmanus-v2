import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { deleteTaskRecord, getTaskRecord, listTaskRecords, updateTaskRecord } from "../workflow/task-store.mjs";

export const RUNNING_TASK_STATUSES = new Set(["RECEIVED", "CONTEXT_BOUND", "PLANNED", "AUTHORIZED", "ASSIGNED", "EXECUTING", "VERIFYING"]);
export const TERMINAL_TASK_STATUSES = new Set(["DELIVERED", "FAILED", "BLOCKED", "CANCELLED", "TIMED_OUT", "PARTIALLY_DELIVERED", "EXPIRED"]);

// RECEIVED has no FAILED edge in the v1 state machine; it must time out instead.
const NO_FAILED_EDGE = new Set(["RECEIVED"]);

// A running task that has not been touched (heartbeat / step progress) for this
// long is treated as a zombie: its runner process is gone but the record still
// says EXECUTING, which is how "running 206 minutes" ghosts appear.
export const STALE_HEARTBEAT_MS = 15 * 60 * 1000;
// Hard ceiling on total runtime even when heartbeats keep arriving.
export const MAX_RUNTIME_MS = 60 * 60 * 1000;

export function lastProgressMs(task) {
  const candidates = [task?.heartbeatAt, task?.updatedAt, task?.statusChangedAt, task?.createdAt];
  for (const value of candidates) {
    const ms = Date.parse(value || "");
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

export function classifyStaleTask(task, nowMs = Date.now()) {
  if (!task || !RUNNING_TASK_STATUSES.has(task.status)) return null;
  const createdMs = Date.parse(task.createdAt || "");
  if (Number.isFinite(createdMs) && nowMs - createdMs >= MAX_RUNTIME_MS) {
    return { outcome: "TIMED_OUT", reason: "runtime_limit_exceeded" };
  }
  const progressMs = lastProgressMs(task);
  if (Number.isFinite(progressMs) && nowMs - progressMs >= STALE_HEARTBEAT_MS) {
    return { outcome: NO_FAILED_EDGE.has(task.status) ? "TIMED_OUT" : "FAILED", reason: "stale_no_progress" };
  }
  return null;
}

export function buildStalePatch(task, verdict, nowMs = Date.now()) {
  const at = new Date(nowMs).toISOString();
  const timedOut = verdict.outcome === "TIMED_OUT";
  const message = timedOut
    ? "任务运行超过上限，已自动回收为超时终态；已有文件改动仍保留在分支中。"
    : "任务长时间无进展，执行进程已失联，已自动回收为失败终态（stale）；已有文件改动仍保留在分支中。";
  const steps = (Array.isArray(task?.steps) ? task.steps : []).map((step) =>
    step?.status === "in_progress" || step?.status === "pending"
      ? { ...step, status: "failed", endedAt: at, error: timedOut ? "已超时自动回收" : "stale: 进程失联自动回收" }
      : step
  );
  const messages = Array.isArray(task?.messages) ? task.messages : [];
  const hasNotice = messages.some((m) => m?.metaType === "task_stale_recovered");
  return {
    status: verdict.outcome,
    patch: {
      error: timedOut ? message : "failed: stale — " + message,
      staleRecoveredAt: at,
      staleReason: verdict.reason,
      pendingAction: null,
      steps,
      messages: hasNotice
        ? messages
        : [...messages, { role: "assistant", metaType: "task_stale_recovered", content: message, at }],
    },
  };
}

// Reconcile one running task: if it is stale or over the runtime ceiling,
// persist its terminal state and audit the recovery. Returns {recovered, task}.
export async function reconcileStaleTask(env, task, { nowMs = Date.now() } = {}) {
  const verdict = classifyStaleTask(task, nowMs);
  if (!verdict) return { recovered: false, task };
  const { status, patch } = buildStalePatch(task, verdict, nowMs);
  let auditError = null;
  try {
    await auditFor(env, task).write(buildEventEnvelope(task, "task.stale_recovered", {
      fromStatus: task.status,
      toStatus: status,
      reason: verdict.reason,
      staleMs: Number.isFinite(lastProgressMs(task)) ? nowMs - lastProgressMs(task) : null,
    }));
  } catch (err) {
    auditError = err instanceof Error ? err.message : String(err);
    console.error("stale_recovery_audit_failed", task?.taskId, auditError);
  }
  try {
    const next = await updateTaskRecord(env, task, status, patch);
    return { recovered: true, task: next, verdict, auditError };
  } catch (err) {
    // A live runner may have legitimately advanced the task between read and
    // write (version conflict / terminal guard). Never force the outcome.
    console.error("stale_recovery_persist_failed", task?.taskId, err instanceof Error ? err.message : String(err));
    return { recovered: false, task, verdict, auditError, persistError: err instanceof Error ? err.message : String(err) };
  }
}

// Delete every finished record in a repo. Running tasks are never touched and
// each deletion writes its own audit event first (fail-closed per task).
export async function clearFinishedTaskRecords(env, user, repo) {
  const items = await listTaskRecords(env, user.userId, repo).catch(() => []);
  const deletable = items.filter((item) => item?.taskId && TERMINAL_TASK_STATUSES.has(item.status));
  let deleted = 0;
  const failures = [];
  for (const item of deletable) {
    const full = await getTaskRecord(env, user.userId, repo, item.taskId).catch(() => null);
    if (!full || full.userId !== user.userId || full.repo !== repo || RUNNING_TASK_STATUSES.has(full.status)) continue;
    try {
      await auditFor(env, full).write(buildEventEnvelope(full, "task.deleted", { repo, status: full.status, deletedBy: user.userId, reason: "clear_finished" }));
      await deleteTaskRecord(env, user.userId, repo, item.taskId);
      deleted += 1;
    } catch (error) {
      failures.push({ taskId: item.taskId, error: error?.status === 404 ? "task_not_found" : "delete_failed" });
    }
  }
  return { deleted, skippedRunning: items.length - deletable.length, failures };
}
