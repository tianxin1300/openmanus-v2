import { checkRunsOnce, mergePullRequest, requiresDeployment } from "../tools/github.mjs";
import { updateTaskRecord } from "../workflow/task-store.mjs";
import { auditFor } from "../audit/index.mjs";
import { buildEventEnvelope } from "../contracts/v1/event-schema.mjs";
import { persistTerminalAuditOrPartial } from "./evidence.mjs";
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
            evidence: { headSha: task.headSha, runId: nextCi.runId, runUrl: nextCi.runUrl, conclusion: probe.conclusion },
          }
        : s
    );
    const messages = hasAsyncMessage(task.messages, "async_ci_failed")
      ? task.messages
      : [...(task.messages || []), { role: "assistant", metaType: "async_ci_failed", content: `CI 异步检查未通过：${humanMessage}`, at: checkedAt }];
    await auditFor(env, task).write(buildEventEnvelope(task, "task.verification.failed", {
      headSha: task.headSha, runId: nextCi.runId, runUrl: nextCi.runUrl, conclusion: probe.conclusion, async: true,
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
          { evidence: { headSha: task.headSha, runId: nextCi.runId, runUrl: nextCi.runUrl, conclusion: "success", async: true } },
          nowMs
        )
      : s
  );
  const timings = computeTaskTimings({ ...task, steps }, {}, nowMs);
  await auditFor(env, task).write(buildEventEnvelope(task, "task.verification.passed", {
    headSha: task.headSha, runId: nextCi.runId, runUrl: nextCi.runUrl, conclusion: "success", async: true,
  })).catch(() => {});

  const changedPaths = Array.isArray(task.diff) ? task.diff.map((d) => d?.path).filter(Boolean) : [];
  const docsOnly = changedPaths.length > 0 && !requiresDeployment(changedPaths);
  const prUrl = task.pr?.url || null;
  const prNum = task.pr?.number || null;

  if (task.approvalMode === "auto_merge_docs" && docsOnly && Number.isInteger(prNum) && !task.mergeSha) {
    try {
      const merged = await mergePullRequest(env, task.repo, prNum, {
        sha: task.headSha,
        mergeMethod: "squash",
        commitTitle: "[V2 Task] " + String(task.instruction || ("PR #" + prNum)).slice(0, 72),
      }, scope);
      const mergedSteps = steps.map((s) =>
        s.id === "server-approval"
          ? completeStepTiming(s, { evidence: { autoMerged: true, mode: "auto_merge_docs", at: checkedAt, prNumber: prNum, mergeSha: merged.sha } }, nowMs)
          : s
      );
      const messages = hasAsyncMessage(task.messages, "async_ci_merged")
        ? task.messages
        : [...(task.messages || []), {
            role: "assistant",
            metaType: "async_ci_merged",
            content: `CI 异步检查已通过并自动合并 PR #${prNum}（\`${merged.sha.slice(0, 8)}\`）。${prUrl ? "\n" + prUrl : ""}`,
            at: checkedAt,
          }];
      const persisted = await persistTerminalAuditOrPartial({
        env,
        task,
        events: [{ type: "git.pr.merged", payload: { prNumber: prNum, url: prUrl, branch: task.branch, headSha: task.headSha, mergeSha: merged.sha, autoMerged: true, needsDeploy: false, async: true } }],
        patch: {
          steps: mergedSteps,
          ci: nextCi,
          pr: { ...task.pr, merged: true, mergeSha: merged.sha },
          approvedAt: checkedAt,
          approvedBy: "policy:auto_merge_docs",
          mergedAt: checkedAt,
          mergeSha: merged.sha,
          needsDeploy: false,
          autoMerged: true,
          messages,
          timings: computeTaskTimings({ ...task, steps: mergedSteps }, {}, nowMs),
        },
        sideEffect: "pr_merge",
        completeOp: "task.delivered",
        partialOp: "git.pr.merge.audit_partial",
        partialMessage: "PR 已自动合并但终态审计写入失败。",
      });
      if (persisted?.task) return persisted.task;
    } catch (mergeErr) {
      await auditFor(env, task).write(buildEventEnvelope(task, "git.pr.auto_merge_failed", {
        prNumber: prNum, error: mergeErr instanceof Error ? mergeErr.message : String(mergeErr), async: true,
      })).catch(() => {});
    }
  }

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
