// Stop真停: void pending approvals (caller clears pendingAction),
// finalize the DO workspace-exec state cancelled, cancel the GitHub
// Runner run (process group killed runner-side), and report any
// residual process honestly instead of pretending everything stopped.
import { taskRecordStub } from "../workflow/task-store.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";

export async function stopRunnerExecution(env, user, repo, task, options = {}) {
  let runnerRunId = null;
  let runnerCancelled = false;
  let residualProcesses = 0;
  try {
    const stub = (options.taskRecordStubImpl || taskRecordStub)(env, user.userId, repo, task.taskId);
    const res = await stub.fetch("https://task.internal/workspace-exec/cancel", { method: "POST", body: "{}" });
    const state = await res.json().catch(() => ({}));
    runnerRunId = state?.runId || null;
    if (state?.active && runnerRunId) {
      try {
        await (options.callTool || callGithubMcpTool)(env, "cancel_run", { repo, run_id: Number(runnerRunId) }, { task });
        runnerCancelled = true;
      } catch { residualProcesses = 1; }
    } else if (state?.active) {
      // Dispatched but run id not claimed yet: DO state is cancelled so
      // nothing can commit, but a runner process may briefly exist.
      residualProcesses = 1;
    }
  } catch { residualProcesses = 1; }
  return { runnerRunId, runnerCancelled, residualProcesses };
}
