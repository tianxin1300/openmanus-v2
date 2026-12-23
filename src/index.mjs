import { authenticate } from "./identity/access.mjs";
import { handleChat } from "./orchestrator/entry.mjs";
import {
  listTasks,
  listRepoFiles,
  readRepoFile,
  readTask,
  readDiff,
  readTaskLogs,
  updateTaskMeta,
  duplicateTask,
  moveTask,
  approveTask,
  cancelTask,
  requestDeploy,
} from "./orchestrator/tasks.mjs";
import { getRuntimeStatus, deployRuntimeManual } from "./orchestrator/deploy.mjs";
import { getConnections, testConnections, addAuthorizedRepository, removeAuthorizedRepository } from "./orchestrator/connections.mjs";
import { getSettings, updateSettings, readUserSettings } from "./orchestrator/settings.mjs";
import { json } from "./shared/http.mjs";
import { redactAllSecrets } from "./providers/keys.mjs";
import { listConfiguredProviders } from "./providers/index.mjs";
import { TaskRecord } from "./workflow/task-record.mjs";
import { AuditRecord } from "./audit/audit-record.mjs";

export function safeErrorMessage(error, env = {}) {
  const message = error instanceof Error ? error.message : String(error);
  return redactAllSecrets(message, env);
}

export { TaskRecord, AuditRecord };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method === "GET" && url.pathname === "/api/login") {
      return Response.redirect(new URL("/cdn-cgi/access/login", url.origin), 302);
    }
    try {
      const principal = await authenticate(request, env);
      if (!principal) return json({ error: "unauthorized" }, 401);
      const userSettings = await readUserSettings(env, principal.userId);
      env = { ...env, AUTH_ALLOWED_REPOS: (userSettings.authorizedRepos || String(env.AUTH_ALLOWED_REPOS || "").split(",").map((x) => x.trim()).filter(Boolean)).join(",") };
      if (request.method === "GET" && url.pathname === "/api/session") {
        const allowedRepos = String(env.AUTH_ALLOWED_REPOS || "").split(",").map((x) => x.trim()).filter(Boolean);
        const settings = await readUserSettings(env, principal.userId);
        return json({
          authenticated: true,
          user: { id: principal.userId, email: principal.email },
          allowedRepos,
          settings,
          configuredProviders: listConfiguredProviders(env, {
            providerOrder: settings.providerOrder,
            preferredProvider: settings.defaultProvider || undefined,
            preferredModel: settings.defaultModel || undefined,
          }),
        });
      }
      if (request.method === "GET" && url.pathname === "/api/settings") return await getSettings(env, principal);
      if ((request.method === "PATCH" || request.method === "PUT") && url.pathname === "/api/settings") return await updateSettings(request, env, principal);
      if (request.method === "GET" && url.pathname === "/api/connections") return await getConnections(env, principal);
      if (request.method === "POST" && url.pathname === "/api/connections/test") return await testConnections(env, principal);
      if (request.method === "POST" && url.pathname === "/api/connections/repos") return await addAuthorizedRepository(request, env, principal);
      if (request.method === "DELETE" && url.pathname === "/api/connections/repos") return await removeAuthorizedRepository(url, env, principal);
      if (request.method === "GET" && url.pathname === "/api/runtime/status") return await getRuntimeStatus(env, principal);
      if (request.method === "POST" && url.pathname === "/api/runtime/deploy") return await deployRuntimeManual(request, env, principal);
      if (request.method === "GET" && url.pathname === "/api/repo/files") return await listRepoFiles(url, env, principal);
      if (request.method === "GET" && url.pathname === "/api/repo/file") return await readRepoFile(url, env, principal);
      if (request.method === "POST" && url.pathname === "/api/chat") return await handleChat(request, env, principal);

      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] === "api" && parts[1] === "tasks" && parts.length === 2 && request.method === "GET") {
        return await listTasks(url, env, principal);
      }
      if (parts[0] === "api" && parts[1] === "tasks" && parts[2] && parts.length <= 4) {
        const [id, action] = parts.slice(2);
        if (request.method === "GET" && !action) return await readTask(id, url, env, principal);
        if (request.method === "PATCH" && !action) return await updateTaskMeta(id, request, url, env, principal);
        if (request.method === "GET" && action === "diff") return await readDiff(id, url, env, principal);
        if (request.method === "GET" && action === "logs") return await readTaskLogs(id, url, env, principal);
        if (request.method === "POST" && action === "approve") return await approveTask(id, url, env, principal);
        if (request.method === "POST" && action === "cancel") return await cancelTask(id, url, env, principal);
        if (request.method === "POST" && action === "deploy") return await requestDeploy(id, url, env, principal);
        if (request.method === "POST" && action === "duplicate") return await duplicateTask(id, url, env, principal);
        if (request.method === "POST" && action === "move") return await moveTask(id, request, url, env, principal);
      }
      return json({ error: "not_found" }, 404);
    } catch (error) {
      return json({ error: "internal_error", message: safeErrorMessage(error, env) }, 500);
    }
  },
};
