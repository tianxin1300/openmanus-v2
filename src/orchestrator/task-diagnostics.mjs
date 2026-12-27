import { diagnoseTaskRecords } from "../workflow/task-store.mjs";
import { json } from "../shared/http.mjs";
import { humanizeToolError } from "./humanize-error.mjs";

export async function diagnoseTaskIndexForUser(url, env, user, { threadListAccess, authorize }) {
  const repo = url.searchParams.get("repo") || "";
  if (!repo) return json({ error: "repo_required" }, 400);
  if (user.actorType !== "user") return json({ error: "user_identity_required" }, 403);
  const access = await threadListAccess(env, user, repo);
  if (!access.ok) return json({ error: access.reason, message: access.message || "仓库历史记录读取权限校验未通过。" }, access.status || 403);
  const resource = { tenantId: user.userId, projectId: repo, resourceId: "__index__" };
  if (!authorize(user, "task:read", resource).allowed) return json({ error: "policy_denied" }, 403);
  try {
    return json({ repo, readOnly: true, ...(await diagnoseTaskRecords(env, user.userId, repo)) });
  } catch (error) {
    return json({ error: "task_diagnostics_unavailable", message: humanizeToolError(error, { repo }).humanMessage }, 503);
  }
}
