// Internal task-status endpoint for the my-github-mcp Worker.
//
// The MCP Worker's get_task_status tool only accepts a signed gateway
// context (user + repository + caller task, minted by this Worker's
// signedMcpHeaders). It then forwards a short-lived HMAC service context
// over the GATEWAY service binding to this route. The lookup is keyed by
// exactly (user, repo, task_id): a task owned by another user or living in
// another repository is indistinguishable from a missing task and returns
// the same 404 task_not_found body, so existence never leaks across scope.
import { getTaskRecord, summarizeTask } from "../workflow/task-store.mjs";
import { json } from "../shared/http.mjs";
import { verifyServiceContext } from "./service-auth.mjs";

const TASK_ID_RE = /^task-[A-Za-z0-9][A-Za-z0-9._:-]{7,100}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export async function handleMcpTaskStatus(request, env) {
  const context = await verifyServiceContext(request, env, {
    aud: "mcp-task-status",
    scope: "task.status.read",
    path: "/api/internal/mcp/task-status",
    validate: (c) =>
      typeof c.user === "string" && Boolean(c.user) &&
      typeof c.repo === "string" && REPO_RE.test(c.repo) &&
      typeof c.task_id === "string" && TASK_ID_RE.test(c.task_id) &&
      typeof c.caller_task_id === "string" && Boolean(c.caller_task_id),
  });
  if (!context) return json({ ok: false, code: "unauthorized" }, 401);
  let body = null;
  try { body = await request.json(); } catch { /* handled below */ }
  if (!body || typeof body !== "object" || Array.isArray(body) || body.task_id !== context.task_id) {
    return json({ ok: false, code: "task_not_found" }, 404);
  }
  if (!env?.TASKS) return json({ ok: false, code: "task_status_unavailable" }, 503);
  let task = null;
  try {
    task = await getTaskRecord(env, context.user, context.repo, context.task_id);
  } catch {
    return json({ ok: false, code: "task_status_unavailable" }, 503);
  }
  // Cross-user / cross-repo / missing all land here with one response.
  if (!task || task.userId !== context.user || task.repo !== context.repo || task.taskId !== context.task_id) {
    return json({ ok: false, code: "task_not_found" }, 404);
  }
  const summary = summarizeTask(task);
  return json({
    ok: true,
    task_id: task.taskId,
    repo: task.repo,
    status: task.status,
    branch: task.branch || null,
    ref: summary.ref,
    thread_type: summary.threadType,
    last_turn_status: summary.lastTurnStatus,
    stream_warning: summary.streamWarning,
    pr_number: summary.prNumber,
    pr_url: summary.prUrl,
    pr_state: summary.prState,
    pr_merged: summary.prMerged,
    merge_sha: summary.mergeSha,
    created_at: summary.createdAt,
    updated_at: summary.updatedAt,
  });
}
