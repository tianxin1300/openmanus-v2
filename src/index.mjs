import { authenticate } from "./identity/access.mjs";
import { handleChat } from "./orchestrator/entry.mjs";
import { readTask, readDiff, approveTask, cancelTask, requestDeploy } from "./orchestrator/tasks.mjs";
import { json } from "./shared/http.mjs";
import { redactAllSecrets } from "./providers/keys.mjs";
export function safeErrorMessage(error, env = {}) {
  const message = error instanceof Error ? error.message : String(error);
  return redactAllSecrets(message, env);
}
import { TaskRecord } from "./workflow/task-record.mjs";
import { AuditRecord } from "./audit/audit-record.mjs";
export { TaskRecord, AuditRecord };
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method === "GET" && url.pathname === "/api/login") return Response.redirect(new URL("/cdn-cgi/access/login", url.origin), 302);
    try {
      const principal = await authenticate(request, env);
      if (!principal) return json({ error: "unauthorized" }, 401);
      if (request.method === "GET" && url.pathname === "/api/session") {
        const allowedRepos = String(env.AUTH_ALLOWED_REPOS || "").split(",").map((x) => x.trim()).filter(Boolean);
        return json({ authenticated: true, user: { id: principal.userId, email: principal.email }, allowedRepos });
      }
      if (request.method === "POST" && url.pathname === "/api/chat") return await handleChat(request, env, principal);
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] === "api" && parts[1] === "tasks" && parts[2] && parts.length <= 4) {
        const [id, action] = parts.slice(2);
        if (request.method === "GET" && !action) return await readTask(id, url, env, principal);
        if (request.method === "GET" && action === "diff") return await readDiff(id, url, env, principal);
        if (request.method === "POST" && action === "approve") return await approveTask(id, url, env, principal);
        if (request.method === "POST" && action === "cancel") return await cancelTask(id, url, env, principal);
        if (request.method === "POST" && action === "deploy") return await requestDeploy(id, url, env, principal);
      }
      return json({ error: "not_found" }, 404);
    } catch (error) {
      return json({ error: "internal_error", message: safeErrorMessage(error, env) }, 500);
    }
  },
};