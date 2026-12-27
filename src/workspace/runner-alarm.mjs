import { callGithubMcpTool } from "../tools/github.mjs";
import { clearTaskAlarm } from "../workflow/alarm-scheduler.mjs";

function parseResult(result) {
  let value = result?.structuredContent || result?.content?.find((item) => item.type === "text")?.text || result;
  if (typeof value === "string") { try { value = JSON.parse(value); } catch { return null; } }
  return value?.data || value?.run || value;
}

function logText(result) {
  let value = result?.structuredContent || result?.content?.find((item) => item.type === "text")?.text || result;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return value; }
  }
  if (typeof value?.logs === "string") return value.logs;
  return (result?.content || []).map((item) => item.text || "").join("\n");
}

function parseLogs(text, snapshotSha) {
  const afterSha = text.match(/AFTER_SHA=([0-9a-f]{40})/i)?.[1] || snapshotSha;
  const changedText = text.match(/CHANGED_PATHS=([^\r\n]+)/)?.[1]?.trim() || "";
  let changedPaths = [];
  if (changedText) {
    try { const parsed = JSON.parse(changedText); changedPaths = Array.isArray(parsed) ? parsed : changedText.split(",").filter(Boolean); }
    catch { changedPaths = changedText.split(",").filter(Boolean); }
  }
  return {
    afterSha, changedPaths,
    logs: text ? [text.slice(-16000)] : [],
    claimReason: text.match(/STREAM_CLAIM_REASON=([^\r\n]+)/)?.[1]?.trim() || null,
    streamWarning: text.match(/STREAM_WARNING=([^\r\n]+)/)?.[1]?.trim() || null,
    streamBatches: Number(text.match(/STREAM_BATCHES_SENT=(\d+)/)?.[1] || 0),
  };
}

function isSubrequestLimit(error) {
  const value = String(error?.code || error?.message || error || "");
  return /worker_subrequest_limit_exceeded|too many subrequests|subrequest limit exceeded/i.test(value);
}

function nextDelay(attempt) {
  return Math.min(30000, 1000 * (2 ** Math.min(5, Math.max(0, attempt))));
}

async function save(storage, state) {
  await storage.put("workspaceExec", state);
}

export async function finalizeWorkspaceExec({ storage, state, status, error = null, now = Date.now() }) {
  const terminal = { ...state, status, phase: status, error, completedAt: now, turnStatus: status === "completed" ? "completed" : "failed" };
  await save(storage, terminal);
  const claimKey = "claim:" + state.toolCallId;
  const claim = await storage.get(claimKey);
  if (claim && claim.toolCallId === state.toolCallId) {
    await storage.put(claimKey, { ...claim, closed: true, tokenHash: null, closedAt: now });
  }
  const lease = await storage.get("branchOwnerLease");
  if (lease && lease.taskId === state.taskId && lease.repo === state.repo && lease.branch === state.branch) {
    await storage.delete("branchOwnerLease");
    await clearTaskAlarm(storage, "branch-lease");
  }
  const pointer = await storage.get("claimPointer");
  if (pointer && pointer.taskId === state.taskId && pointer.toolCallId === state.toolCallId) {
    await storage.delete("claimPointer");
  }
  return terminal;
}

export async function advanceWorkspaceExecAlarm({ env, task, storage, setAlarm, callTool = callGithubMcpTool }) {
  let state = await storage.get("workspaceExec");
  if (!state || state.status !== "pending") return false;
  const taskSnapshot = await storage.get("task");
  if (taskSnapshot?.status === "CANCELLED") {
    await finalizeWorkspaceExec({ storage, state, status: "cancelled", error: "task_cancelled" });
    return false;
  }
  const now = Date.now();
  if (!Number.isFinite(state.deadlineAt) || now >= state.deadlineAt) {
    await finalizeWorkspaceExec({ storage, state, status: "timed_out", error: state.runId ? "workspace_runner_timeout" : "runner_claim_timeout", now });
    return true;
  }
  if (state.phase === "wait_claim") {
    const claim = await storage.get("claim:" + state.toolCallId);
    if (!claim?.claimed || !Number.isSafeInteger(Number(claim.runId)) || Number(claim.runId) < 1) {
      {
        let listing;
        try { listing = parseResult(await callTool(env, "list_runs", { repo: state.repo, event: "workflow_dispatch", branch: "main", per_page: 100, page: 1 }, { task })); }
        catch (error) {
          const attempts = (state.attempts || 0) + 1;
          await save(storage, { ...state, attempts, lastErrorCode: isSubrequestLimit(error) ? "worker_subrequest_limit_exceeded" : String(error?.code || error?.message || "workspace_alarm_error").slice(0, 120), lastCheckedAt: now });
          await setAlarm(now + nextDelay(attempts));
          return true;
        }
        const runs = Array.isArray(listing) ? listing : listing?.workflow_runs || listing?.runs || [];
        const found = runs.find((run) => run?.path?.includes(".github/workflows/workspace-runner.yml")
          && run.event === "workflow_dispatch" && run.head_branch === "main"
          && String(run.display_title || "").startsWith("Workspace Exec " + state.toolCallId + " · ")
          && String(run.display_title || "").includes(state.requestId));
        if (found?.id) {
          state = { ...state, phase: "get_run", runId: Number(found.id), runUrl: found.html_url || null, attempts: 0 };
          await save(storage, state);
          await setAlarm(now + 1000);
          return true;
        }
      }
      const attempts = (state.attempts || 0) + 1;
      await setAlarm(now + nextDelay(attempts));
      await save(storage, { ...state, attempts, lastCheckedAt: now });
      return true;
    }
    state = { ...state, phase: "get_run", runId: Number(claim.runId), runUrl: claim.runUrl || null, attempts: 0 };
    await save(storage, state);
  }
  try {
    if (state.phase === "get_run") {
      const run = parseResult(await callTool(env, "get_run", { repo: state.repo, run_id: state.runId }, { task }));
      if (!run || Number(run.id) !== state.runId) throw new Error("workspace_run_id_mismatch");
      if (run.status !== "completed") {
        const attempts = (state.attempts || 0) + 1;
        await save(storage, { ...state, attempts, lastCheckedAt: now, runStatus: run.status || "unknown", runUrl: run.html_url || state.runUrl });
        await setAlarm(now + nextDelay(attempts));
        return true;
      }
      state = { ...state, phase: "get_jobs", attempts: 0, runStatus: run.status, runConclusion: run.conclusion || "failure", runUrl: run.html_url || state.runUrl };
      await save(storage, state);
      await setAlarm(now + 1000);
      return true;
    }
    if (state.phase === "get_jobs") {
      const raw = parseResult(await callTool(env, "list_run_jobs", { repo: state.repo, run_id: state.runId, filter: "latest", per_page: 100, page: 1 }, { task }));
      const jobs = Array.isArray(raw) ? raw : raw?.jobs || [];
      const job = jobs.find((item) => item.name === "exec") || jobs[0] || null;
      if (!job) throw new Error("workspace_runner_exec_job_missing");
      state = { ...state, phase: "get_logs", jobId: job.id, jobConclusion: job.conclusion || "failure" };
      await save(storage, state);
      await setAlarm(now + 1000);
      return true;
    }
    if (state.phase === "get_logs") {
      const raw = await callTool(env, "get_job_logs", { repo: state.repo, job_id: state.jobId }, { task });
      const parsed = parseLogs(logText(raw), state.snapshotSha);
      const success = state.runConclusion === "success" && state.jobConclusion === "success";
      await finalizeWorkspaceExec({ storage, state: { ...state, ...parsed }, status: success ? "completed" : "failed", now,
        error: success ? null : "workspace_runner_failed:" + state.runConclusion + ":" + state.jobConclusion });
      return true;
    }
  } catch (error) {
    const attempts = (state.attempts || 0) + 1;
    const subrequestLimit = isSubrequestLimit(error);
    if (attempts <= 5 && now + nextDelay(attempts) < state.deadlineAt) {
      await save(storage, { ...state, attempts, lastErrorCode: subrequestLimit ? "worker_subrequest_limit_exceeded" : String(error?.code || error?.message || "workspace_alarm_error").slice(0, 120), lastCheckedAt: now });
      await setAlarm(now + nextDelay(attempts));
      return true;
    }
    await finalizeWorkspaceExec({ storage, state, status: "failed", now, error: subrequestLimit ? "worker_subrequest_limit_exceeded" : String(error?.code || error?.message || "workspace_alarm_error").slice(0, 200) });
    return true;
  }
  await setAlarm(now + 1000);
  return true;
}