// Internal write-loop self-check endpoint.
//
// Runs the exact approved-write execution path (executeConfirmedCommand:
// auto task branch -> signed blob upload -> Runner dispatch -> branch
// commit) against a throwaway branch/file, then deletes the branch and
// verifies it is gone. This exists so the production chain can be proven
// end to end without asking the user to click an approval card as a test.
//
// Auth: same service-token HMAC context as the task-status endpoint
// (aud "self-check", scope "write_loop.selfcheck"), 60s window. The repo
// is fixed to the first AUTH_ALLOWED_REPOS entry; the caller cannot pick
// a repository, branch, file or command.
import { json } from "../shared/http.mjs";
import { verifyServiceContext } from "./service-auth.mjs";
import { executeConfirmedCommand } from "./command-execution.mjs";
import { EXPLICIT_WRITE_BATCH_SOURCE } from "./explicit-write-batch.mjs";
import { taskBranchName } from "./branch-fallback.mjs";
import { actor } from "./principal.mjs";
import { callGithubMcpTool } from "../tools/github.mjs";
import { createTaskRecord, deleteTaskRecord } from "../workflow/task-store.mjs";

export const SELF_CHECK_PATH = "/api/internal/self-check/write-loop";

function toolObject(result) {
  if (result?.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
  const text = result?.content?.find((item) => item?.type === "text")?.text;
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return { text }; }
  }
  return result ?? null;
}

export async function handleWriteLoopSelfCheck(request, env, options = {}) {
  const context = await verifyServiceContext(request, env, {
    aud: "self-check",
    scope: "write_loop.selfcheck",
    path: SELF_CHECK_PATH,
  });
  if (!context) return json({ ok: false, code: "unauthorized" }, 401);
  const repo = String(env?.AUTH_ALLOWED_REPOS || "").split(",").map((r) => r.trim()).filter(Boolean)[0] || "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    return json({ ok: false, code: "self_check_repo_unconfigured" }, 503);
  }
  const uuid = crypto.randomUUID();
  const suffix = uuid.replace(/-/g, "").slice(0, 12);
  // Same chat-<uuid> shape as real conversations: the dispatch relay
  // rejects any other task_id form (relay_task_id_invalid).
  const taskId = "chat-" + uuid;
  const branch = taskBranchName(taskId);
  const path = "docs/self-check-" + suffix + ".md";
  const user = { userId: "self-check", actorId: "self-check", actorType: "service", authnMethod: "service-token" };
  const task = { userId: user.userId, taskId, repo, branch, selfCheck: true };
  const segments = [];
  const record = (segment, ok, detail = {}) => segments.push({ segment, ok: Boolean(ok), ...detail });

  // Record every MCP tool the blob-upload leg calls, with its outcome, so
  // the report shows each segment's real status instead of one verdict.
  const baseCallTool = options.callTool || callGithubMcpTool;
  const callTool = async (e, name, args, scope) => {
    try {
      const result = await baseCallTool(e, name, args, scope);
      const parsed = toolObject(result);
      const error = result?.isError ? String(parsed?.error || "mcp_tool_error") : null;
      record(name, !error, error ? { error } : {});
      return result;
    } catch (error) {
      record(name, false, { error: String(error?.message || error).slice(0, 160) });
      throw error;
    }
  };

  // The Runner claim / workspace-exec state machine keys off a real
  // TaskRecord; mint a throwaway one under the self-check identity and
  // delete it during cleanup.
  const createTask = options.createTaskImpl || createTaskRecord;
  const deleteTask = options.deleteTaskImpl || deleteTaskRecord;
  try {
    await createTask(env, { ...task, status: "RUNNING", ref: branch, messages: [], createdAt: new Date().toISOString() });
    record("create_task_record", true);
  } catch (error) {
    record("create_task_record", false, { error: String(error?.message || error).slice(0, 160) });
  }

  const execute = options.executeImpl || executeConfirmedCommand;
  let result = null;
  let execError = null;
  try {
    result = await execute({
      env, user, repo, task,
      commands: ["git status"],
      fileWrites: [{ path, content: "write-loop self-check " + suffix }],
      source: EXPLICIT_WRITE_BATCH_SOURCE,
      callTool,
      timeoutMs: 180000,
      toolCallId: "selfcheck-" + suffix,
      branch,
      provider: null,
      principal: actor(user),
    });
  } catch (error) {
    execError = String(error?.message || error).slice(0, 200);
  }
  const execution = result?.execution || null;
  record("execute_confirmed_command", result?.status < 400 && execution?.ok === true, {
    status: result?.status ?? null,
    ...(execError ? { error: execError } : {}),
    ...(execution?.error ? { error: String(execution.error).slice(0, 160) } : {}),
    branch,
    patch_blob_sha: result?.patchBlobSha || null,
    run_id: execution?.run_id ?? null,
    run_url: execution?.run_url || null,
    after_sha: execution?.after_sha || null,
    changed_paths: execution?.changed_paths || [],
  });

  // Verify the Runner commit landed on the throwaway branch, then clean
  // the branch up and verify absence. Cleanup runs even on failure.
  const probeScope = { authorizedRepos: new Set([repo]) };
  const probe = options.probeImpl || (async (name, args) => toolObject(await baseCallTool(env, name, args, probeScope)));
  try {
    const head = await probe("get_branch", { repo, branch });
    record("verify_branch_head", /^[0-9a-f]{40}$/.test(String(head?.commit?.sha || "")), { sha: head?.commit?.sha || null });
  } catch (error) {
    record("verify_branch_head", false, { error: String(error?.message || error).slice(0, 160) });
  }
  try {
    const deleted = await probe("delete_branch", { repo, branch });
    record("cleanup_delete_branch", deleted?.deleted === true || deleted?.verified_absent === true, {
      deleted: deleted?.deleted ?? null, verified_absent: deleted?.verified_absent ?? null,
    });
  } catch (error) {
    record("cleanup_delete_branch", false, { error: String(error?.message || error).slice(0, 160) });
  }
  try {
    await deleteTask(env, user.userId, repo, taskId);
    record("cleanup_delete_task_record", true);
  } catch (error) {
    record("cleanup_delete_task_record", false, { error: String(error?.message || error).slice(0, 160) });
  }
  const ok = segments.every((s) => s.ok);
  return json({
    ok,
    repo,
    branch,
    path,
    patch_blob_sha: result?.patchBlobSha || null,
    after_sha: execution?.after_sha || null,
    run_id: execution?.run_id ?? null,
    run_url: execution?.run_url || null,
    reply: result?.reply || null,
    segments,
  }, ok ? 200 : 502);
}
