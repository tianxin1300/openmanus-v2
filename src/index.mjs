import { authenticate } from "./identity/access.mjs";
import { handleRunnerClaim, handleRunnerEvents } from "./workspace/runner-stream.mjs";
import { streamTaskEvents } from "./orchestrator/task-stream.mjs";
import { handleChatTurn } from "./orchestrator/chat-turn.mjs";
import { aliasEndpoint, clearTurnCaches, scrubResponse } from "./shared/turn-budget.mjs";
import {
  listTasks,
  diagnoseTaskIndex,
  listRepoFiles,
  readRepoFile,
  listPlugins,
  readTask,
  readTaskPlugins,
  readDiff,
  readTaskLogs,
  updateTaskMeta,
  duplicateTask,
  moveTask,
  approveTask,
  cancelTask,
  deleteTask,
  clearFinishedTasks,
  requestDeploy,
} from "./orchestrator/tasks.mjs";
import { decideTaskApproval, retryTaskChatTurn } from "./orchestrator/approval-decision.mjs";
import { handleMcpTaskStatus } from "./orchestrator/mcp-task-status.mjs";
import { handleWriteLoopSelfCheck, SELF_CHECK_PATH } from "./orchestrator/self-check.mjs";
import { handleModelProbe, MODEL_PROBE_PATH } from "./orchestrator/model-probe-endpoint.mjs";
import { expireTaskManually } from "./orchestrator/approval-expiry.mjs";
import { getRuntimeStatus, deployRuntimeManual } from "./orchestrator/deploy.mjs";
import { readTaskEvidence, queryEvidence, recoverAudit } from "./orchestrator/evidence.mjs";
import { getSettings, updateSettings, readUserSettings } from "./orchestrator/settings.mjs";
import { listSecretBindingsMetadata, writeSecretBinding } from "./orchestrator/secret-bindings.mjs";
import { getGitHubAppStatus, verifyGitHubAppCredentials, startGitHubAppConnection, handleGitHubAppCallback, updateGitHubAppRepositories, disconnectGitHubApp } from "./orchestrator/github-app.mjs";
import { json } from "./shared/http.mjs";
import { humanizeToolError } from "./orchestrator/humanize-error.mjs";
import { redactAllSecrets } from "./providers/keys.mjs";
import { listConfiguredProviders } from "./providers/index.mjs";
import { TaskRecord } from "./workflow/task-record.mjs";
import { AuditRecord } from "./audit/audit-record.mjs";
import { ConnectionRecord } from "./workflow/connection-record.mjs";

// Single humanize boundary: raw machine strings (including composites like
// provider_all_unavailable:groq=429) never reach the response body.
export function safeErrorMessage(error, env = {}) {
  return redactAllSecrets(humanizeToolError(error).humanMessage, env);
}

export { TaskRecord, AuditRecord, ConnectionRecord };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (request.method === "GET" && url.pathname === "/api/login") {
      return Response.redirect(new URL("/cdn-cgi/access/login", url.origin), 302);
    }
    if (request.method === "GET" && url.pathname === "/api/github/app/callback") { clearTurnCaches(); return await handleGitHubAppCallback(request, env); }
    // Service-to-service only: HMAC service context from my-github-mcp,
    // verified inside the handler; no user session is involved.
    if (request.method === "POST" && url.pathname === "/api/internal/mcp/task-status") return await handleMcpTaskStatus(request, env);
    if (request.method === "POST" && url.pathname === SELF_CHECK_PATH) return await handleWriteLoopSelfCheck(request, env);
    if (request.method === "POST" && url.pathname === MODEL_PROBE_PATH) return await handleModelProbe(request, env);
    try {
      const principal = await authenticate(request, env);
      if (!principal) return json({ error: "unauthorized" }, 401);
      if (request.method === "POST" && url.pathname === "/api/runner/claim") return await handleRunnerClaim(request, env, principal);
      if (request.method === "POST" && url.pathname === "/api/runner/events") return await handleRunnerEvents(request, env, principal);
      if (principal.actorType === "service") {
        const sessionHealth = request.method === "GET" && url.pathname === "/api/session";
        const threadIndexRead = request.method === "GET" && url.pathname === "/api/tasks" && url.searchParams.has("repo");
        if (!sessionHealth && !threadIndexRead) return json({ error: "service_read_only_scope" }, 403);
      }
      if (request.method === "GET" && url.pathname === "/api/session") {
        const [appStatus, settings] = await Promise.all([
          getGitHubAppStatus(env, principal),
          readUserSettings(env, principal.userId),
        ]);
        const appData = await appStatus.json();
        const allowedRepos = appData.status === "connected"
          ? appData.repositories.filter((repo) => repo.selected).map((repo) => repo.fullName)
          : principal.actorType === "user"
            ? String(env.AUTH_ALLOWED_REPOS || "").split(",").map((repo) => repo.trim()).filter((repo) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))
            : [];
        const configured = listConfiguredProviders(env, {
          providerOrder: settings.providerOrder,
          preferredProvider: settings.defaultProvider || undefined,
          preferredModel: settings.defaultModel || undefined,
        });
        const alias = (id) => aliasEndpoint(env, id);
        return await scrubResponse(json({
          authenticated: true,
          user: { id: principal.userId, email: principal.email },
          allowedRepos,
          githubApp: appData,
          settings,
          configuredProviders: {
            ...configured,
            defaultModel: alias(configured.defaultModel),
            providers: configured.providers.map((p) => ({ ...p, models: p.models.map(alias) })),
          },
        }));
      }
      if (request.method === "GET" && url.pathname === "/api/connections/github/app/self-check") return await verifyGitHubAppCredentials(env, principal);
      if (request.method === "GET" && url.pathname === "/api/connections/github/app") return await getGitHubAppStatus(env, principal);
      if (request.method === "POST" && url.pathname === "/api/connections/github/app/start") return await startGitHubAppConnection(request, env, principal);
      if (request.method === "PUT" && url.pathname === "/api/connections/github/app/repositories") return await updateGitHubAppRepositories(request, env, principal);
      if (request.method === "DELETE" && url.pathname === "/api/connections/github/app") return await disconnectGitHubApp(env, principal);
      if (request.method === "GET" && url.pathname === "/api/settings/secrets") return await listSecretBindingsMetadata(env, principal);
      if (request.method === "POST" && url.pathname === "/api/settings/secrets") return await writeSecretBinding(request, env, principal);
      if (request.method === "GET" && url.pathname === "/api/settings") return await getSettings(env, principal);
      if ((request.method === "PATCH" || request.method === "PUT") && url.pathname === "/api/settings") return await updateSettings(request, env, principal);
      if (request.method === "GET" && url.pathname === "/api/plugins") return await listPlugins(env, principal);
      if (request.method === "GET" && url.pathname === "/api/runtime/status") return await getRuntimeStatus(env, principal);
      if (request.method === "POST" && url.pathname === "/api/runtime/deploy") return await deployRuntimeManual(request, env, principal);
      if (request.method === "GET" && url.pathname === "/api/repo/files") return await listRepoFiles(url, env, principal);
      if (request.method === "GET" && url.pathname === "/api/repo/file") return await readRepoFile(url, env, principal);
      if (request.method === "POST" && url.pathname === "/api/chat") return await handleChatTurn(request, env, principal);

      if (request.method === "GET" && url.pathname === "/api/evidence") return await queryEvidence(url, env, principal);
      if (request.method === "GET" && url.pathname === "/api/tasks/diagnostics") return await scrubResponse(await diagnoseTaskIndex(url, env, principal));

      const parts = url.pathname.split("/").filter(Boolean);
      if (parts[0] === "api" && parts[1] === "tasks" && parts.length === 2 && request.method === "GET") {
        return await scrubResponse(await listTasks(url, env, principal));
      }
      if (parts[0] === "api" && parts[1] === "tasks" && parts[2] === "clear-finished" && parts.length === 3 && request.method === "POST") {
        return await clearFinishedTasks(url, env, principal);
      }
      if (parts[0] === "api" && parts[1] === "tasks" && parts[2] && parts.length === 5 && parts[3] === "audit" && parts[4] === "recover" && request.method === "POST") {
        return await recoverAudit(parts[2], url, env, principal);
      }
      if (parts[0] === "api" && parts[1] === "tasks" && parts[2] && parts.length === 5 && parts[3] === "chat-turn" && parts[4] === "retry" && request.method === "POST") {
        return await retryTaskChatTurn(parts[2], request, url, env, principal);
      }
      if (parts[0] === "api" && parts[1] === "tasks" && parts[2] && parts.length <= 4) {
        const [id, action] = parts.slice(2);
        if (request.method === "GET" && !action) return await scrubResponse(await readTask(id, url, env, principal));
        if (request.method === "PATCH" && !action) return await updateTaskMeta(id, request, url, env, principal);
        if (request.method === "DELETE" && !action) return await deleteTask(id, url, env, principal);
        if (request.method === "GET" && action === "diff") return await readDiff(id, url, env, principal);
        if (request.method === "GET" && action === "logs") return await readTaskLogs(id, url, env, principal);
        if (request.method === "GET" && action === "events") return await streamTaskEvents(id, request, url, env, principal);
        if (request.method === "GET" && action === "plugins") return await readTaskPlugins(id, url, env, principal);
        if (request.method === "GET" && action === "evidence") return await readTaskEvidence(id, url, env, principal);
        if (request.method === "POST" && action === "approve") return await approveTask(id, url, env, principal);
        if (request.method === "POST" && action === "approval-decision") return await decideTaskApproval(id, request, url, env, principal);
        if (request.method === "POST" && action === "cancel") return await cancelTask(id, url, env, principal);
        if (request.method === "POST" && action === "expire") return await expireTaskManually(id, url, env, principal);
        if (request.method === "POST" && action === "deploy") return await requestDeploy(id, url, env, principal);
        if (request.method === "POST" && action === "duplicate") return await duplicateTask(id, url, env, principal);
        if (request.method === "POST" && action === "move") return await moveTask(id, request, url, env, principal);
      }
      return json({ error: "not_found" }, 404);
    } catch (error) {
      const failure = humanizeToolError(error);
      console.error("request_failed", JSON.stringify({ code: failure.machineCode, detail: String(error?.detail || error?.message || error).slice(0, 300), attemptCount: error?.attemptCount || 0 }));
      return json({ error: failure.machineCode === "unknown_error" ? "internal_error" : failure.machineCode, message: safeErrorMessage(error, env) }, 500);
    }
  },
};
