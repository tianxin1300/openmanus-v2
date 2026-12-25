import { checkRunsOnce } from "../tools/github.mjs";
import { updateTaskRecord } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { completeStepTiming, computeTaskTimings } from "./fast-lane.mjs";
import { humanizeToolError } from "./humanize-error.mjs";

const MAX_PENDING_CI_AGE_MS = 15 * 60 * 1000;

function hasAsyncMessage(messages, kind) {
  return Array.isArray(messages) && messages.some((m) => m?.metaType === kind);
}

export async function scheduleCiFollowUpAlarm(state, task, delayMs = 12000) {
  if (!state?.storage?.setAlarm) return;
  if (!task || task.status !== "AWAITING_APPROVAL" || task.ci?.status !== "pending") return;
  const startedMs = Date.parse(task.ci?.startedAt || task.createdAt || "");
  if (Number.isFinite(startedMs) && Date.now() - startedMs > MAX_PENDING_CI_AGE_MS) return;
  await state.storage.setAlarm(Date.now() + Math.max(500, delayMs));
}

export async function requestCiFollowUpSchedule(env, task, delayMs = 12000) {
  if (!env?.TASKS || !task?.userId || !task?.repo || !task?.taskId) return;
  try {
    const id = env.TASKS.idFromName(`${task.userId}\u0000${task.repo}\u0000${task.taskId}`);
    await env.TASKS.get(id).fetch("https://task.internal/ci/schedule", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delayMs }),
    });
  } catch {}
}

export async function syncPendingDocsCi(env, task, scope) {
  if (!task || task.status !== "AWAITING_APPROVAL" || task.ci?.status !== "pending" || !task.headSha || !env?.MY_GITHUB_MCP) {
    return task;
  }
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  let probe;
  try {
    probe = await checkRunsOnce(env, task.repo, task.headSha, scope);
  } catch {
    return task;
  }

  if (!probe.done) {
    const changedRun = (probe.runId && probe.runId !== task.ci?.runId) || (probe.runUrl && probe.runUrl !== task.ci?.runUrl);
    if (!changedRun) return task;
    return updateTaskRecord(env, task, null, {
      ci: {
        ...task.ci,
        runId: probe.runId || task.ci?.runId || null,
        runIds: probe.runIds || task.ci?.runIds || [],
        runUrl: probe.runUrl || task.ci?.runUrl || null,
        runStatus: probe.status || "in_progress",
        checkedAt,
      },
    }).catch(() => task);
  }

  const nextCi = {
    status: "completed",
    conclusion: probe.conclusion,
    async: true,
    headSha: task.headSha,
    runId: probe.runId || task.ci?.runId || null,
    runIds: probe.runIds || task.ci?.runIds || [],
    checkedRunCount: probe.checkedRunCount || probe.runIds?.length || 1,
    runUrl: probe.runUrl || task.ci?.runUrl || null,
    startedAt: task.ci?.startedAt || null,
    completedAt: checkedAt,
  };

  if (probe.conclusion !== "success") {
    const { humanMessage } = humanizeToolError(probe.error || "ci_failed", { repo: task.repo });
    const steps = (task.steps || []).map((s) =>
      s.id === "server-verification"
        ? {
            ...s,
            status: "failed",
            endedAt: checkedAt,
            ...(Number.isFinite(Date.parse(s.startedAt || nextCi.startedAt || ""))
              ? { durationMs: Math.max(1, nowMs - Date.parse(s.startedAt || nextCi.startedAt || "")) }
              : {}),
            error: humanMessage,
            evidence: { headSha: task.headSha, runId: nextCi.runId, runIds: nextCi.runIds, checkedRunCount: nextCi.checkedRunCount, runUrl: nextCi.runUrl, conclusion: probe.conclusion },
          }
        : s
    );
    const messages = hasAsyncMessage(task.messages, "async_ci_failed")
      ? task.messages
      : [...(task.messages || []), { role: "assistant", metaType: "async_ci_failed", content: `CI 异步检查未通过：${humanMessage}`, at: checkedAt }];
    await auditFor(env, task).write(buildEventEnvelope(task, "task.verification.failed", {
      headSha: task.headSha, runId: nextCi.runId, runIds: nextCi.runIds, checkedRunCount: nextCi.checkedRunCount, runUrl: nextCi.runUrl, conclusion: probe.conclusion, async: true,
    })).catch(() => {});
    return updateTaskRecord(env, task, null, {
      steps,
      ci: nextCi,
      messages,
      timings: computeTaskTimings({ ...task, steps }, {}, nowMs),
    }).catch(() => task);
  }

  const steps = (task.steps || []).map((s) =>
    s.id === "server-verification"
      ? completeStepTiming(
          { ...s, startedAt: s.startedAt || nextCi.startedAt },
          { evidence: { headSha: task.headSha, runId: nextCi.runId, runIds: nextCi.runIds, checkedRunCount: nextCi.checkedRunCount, runUrl: nextCi.runUrl, conclusion: "success", async: true } },
          nowMs
        )
      : s
  );
  const timings = computeTaskTimings({ ...task, steps }, {}, nowMs);
  await auditFor(env, task).write(buildEventEnvelope(task, "task.verification.passed", {
    headSha: task.headSha, runId: nextCi.runId, runIds: nextCi.runIds, checkedRunCount: nextCi.checkedRunCount, runUrl: nextCi.runUrl, conclusion: "success", async: true,
  })).catch(() => {});

  const prUrl = task.pr?.url || null;
  const prNum = task.pr?.number || null;

  const messages = hasAsyncMessage(task.messages, "async_ci_passed")
    ? task.messages
    : [...(task.messages || []), {
        role: "assistant",
        metaType: "async_ci_passed",
        content: `CI 异步检查已通过${nextCi.runUrl ? `（[查看 Run](${nextCi.runUrl})）` : ""}，PR ${prNum ? "#" + prNum : ""} 可批准合并。`,
        at: checkedAt,
      }];
  return updateTaskRecord(env, task, null, { steps, ci: nextCi, messages, timings }).catch(() => task);
}
