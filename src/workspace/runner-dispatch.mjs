// Default Workspace Runner dispatch: relay workflow_dispatch + DO state
// polling. Extracted from executor.mjs; behavior unchanged except the wait
// helper is shared with the alreadyStarted idempotent-replay path.
import { callGithubMcpTool } from "../tools/github.mjs";
import { taskRecordStub } from "../workflow/task-store.mjs";

export const WORKSPACE_RUNNER_WORKFLOW = "workspace-runner.yml";
const TERMINAL = new Set(["completed", "failed", "timed_out"]);

function stateToResult(state, snapshotSha) {
  return {
    status: state.status, afterSha: state.afterSha || snapshotSha,
    changedPaths: Array.isArray(state.changedPaths) ? state.changedPaths : [],
    logs: Array.isArray(state.logs) ? state.logs : [],
    runId: state.runId || null, runUrl: state.runUrl || null,
    claimReason: state.claimReason || null, streamWarning: state.streamWarning || null,
    streamBatches: Number(state.streamBatches) || 0,
    error: state.error || null,
  };
}

// Poll DO workspace-exec state until terminal / timeout / abort. Used both
// after dispatch and when start reports alreadyStarted (same key replay:
// wait for the original execution instead of failing or re-dispatching).
export async function waitForWorkspaceExecState({ stub, toolCallId, timeoutMs, snapshotSha, signal = null, onCancelRun = null }) {
  const deadline = Date.now() + Math.min(timeoutMs + 45000, 330000);
  let state = null;
  let delayMs = 500;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      const runId = Number(state?.runId || 0);
      let runnerCancelled = false;
      if (runId > 0 && onCancelRun) { try { await onCancelRun(runId); runnerCancelled = true; } catch { /* best effort */ } }
      return { status: "cancelled", afterSha: snapshotSha, changedPaths: [], logs: ["Workspace Runner cancelled after task stop."], runId: runId || null, runUrl: state?.runUrl || null, runnerCancelled };
    }
    const response = await stub.fetch("https://task.internal/workspace-exec/read?tool_call_id=" + encodeURIComponent(toolCallId));
    if (response.ok) state = await response.json();
    if (state && TERMINAL.has(state.status)) return stateToResult(state, snapshotSha);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    delayMs = Math.min(2000, delayMs * 2);
  }
  const runId = Number(state?.runId || 0);
  return { status: "timed_out", afterSha: snapshotSha, changedPaths: [], logs: ["Workspace Runner DO alarm did not reach a terminal state before timeout."], runId: runId || null, runUrl: state?.runUrl || null };
}

export function createRunnerDispatch({ env, task, scope }) {
  return async (payload) => {
    await callGithubMcpTool(env, "dispatch_workflow", {
      repo: payload.repo, target_workflow: WORKSPACE_RUNNER_WORKFLOW, target_ref: "main",
      target_inputs: {
        repo: payload.repo, branch: payload.branch, task_id: payload.taskId, tool_call_id: payload.toolCallId,
        commands_json: JSON.stringify(payload.commands), timeout_sec: String(payload.timeoutSec), snapshot_sha: payload.snapshotSha, request_id: payload.requestId,
        read_only: payload.readOnly ? "true" : "false",
        ...(payload.patchBlobSha ? { patch_blob_sha: payload.patchBlobSha } : {}),
        ...(payload.claimId && payload.tenantKey ? { claim_id: payload.claimId, tenant_key: payload.tenantKey } : {}),
      },
    }, scope);
    const stub = taskRecordStub(env, task.userId, payload.repo, payload.taskId);
    return waitForWorkspaceExecState({
      stub, toolCallId: payload.toolCallId, timeoutMs: payload.timeoutMs,
      snapshotSha: payload.snapshotSha, signal: payload.signal,
      onCancelRun: (runId) => callGithubMcpTool(env, "cancel_run", { repo: payload.repo, run_id: runId }, scope),
    });
  };
}
